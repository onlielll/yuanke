use super::*;
use crate::models::{
    LotteryAuditResult, LotteryAuditState, LotteryAuditStatus, RushPlanState, TrialSnapshot,
    TrialSnapshotEntry,
};

fn checked_term(db: &Connection, id: &str, expected: Option<&str>) -> Result<String> {
    let term: String = db
        .query_row("SELECT term_id FROM watchlists WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .optional()?
        .ok_or(AppError::NotFound("课表方案"))?;
    if expected.is_some_and(|t| t != term) {
        return Err(AppError::Input("方案学期已变更，请刷新后重试。"));
    }
    Ok(term)
}

pub(super) fn plan_codes(db: &Connection, id: &str) -> Result<BTreeSet<String>> {
    let mut stmt = db.prepare("SELECT code FROM watchlist_codes WHERE watchlist_id=?1")?;
    let rows = stmt.query_map([id], |r| r.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn rush(db: &Connection, id: &str, term: &str) -> Result<RushPlanState> {
    Ok(db
        .query_row(
            "SELECT data FROM rush_plans WHERE watchlist_id=?1 AND term_id=?2",
            params![id, term],
            |r| json_column(r, 0),
        )
        .optional()?
        .unwrap_or_else(|| RushPlanState {
            watchlist_id: id.into(),
            term_id: term.into(),
            ..Default::default()
        }))
}

pub(super) fn import_rush(db: &Connection, id: &str, term: &str, source: &RushPlanState) -> Result<()> {
    if !rush(db, id, term)?.updated_at.is_empty() {
        return Ok(());
    }
    let mut state = source.clone();
    state.watchlist_id = id.into();
    state.term_id = term.into();
    state.updated_at = now();
    put_rush(db, &state)
}

fn put_rush(db: &Connection, state: &RushPlanState) -> Result<()> {
    let codes = plan_codes(db, &state.watchlist_id)?;
    if state
        .course_order
        .iter()
        .chain(&state.locked_codes)
        .chain(&state.done_codes)
        .chain(&state.excluded_codes)
        .chain(state.class_ranks.keys())
        .any(|c| !codes.contains(c))
    {
        return Err(AppError::Input("抢选清单含方案外的课号。"));
    }
    db.execute(
        "INSERT OR REPLACE INTO rush_plans(watchlist_id,term_id,data) VALUES(?1,?2,?3)",
        params![
            state.watchlist_id,
            state.term_id,
            serde_json::to_string(state)?
        ],
    )?;
    Ok(())
}

fn snapshot(db: &Connection, id: &str) -> Result<Option<TrialSnapshot>> {
    Ok(db
        .query_row(
            "SELECT data FROM trial_snapshots WHERE watchlist_id=?1",
            [id],
            |r| json_column(r, 0),
        )
        .optional()?)
}

fn put_snapshot(db: &Connection, state: &TrialSnapshot) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO trial_snapshots(watchlist_id,data) VALUES(?1,?2)",
        params![state.watchlist_id, serde_json::to_string(state)?],
    )?;
    Ok(())
}

fn audit(db: &Connection, id: &str) -> Result<Option<LotteryAuditState>> {
    Ok(db
        .query_row(
            "SELECT data FROM lottery_audits WHERE watchlist_id=?1",
            [id],
            |r| json_column(r, 0),
        )
        .optional()?)
}

fn put_audit(db: &Connection, state: &LotteryAuditState) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO lottery_audits(watchlist_id,data) VALUES(?1,?2)",
        params![state.watchlist_id, serde_json::to_string(state)?],
    )?;
    Ok(())
}

pub(super) fn prune(db: &Connection, id: &str, removed: &BTreeSet<String>) -> Result<()> {
    if removed.is_empty() {
        return Ok(());
    }
    let keep = |code: &String| !removed.contains(code);
    let mut stmt = db.prepare("SELECT data FROM rush_plans WHERE watchlist_id=?1")?;
    let plans = stmt
        .query_map([id], |r| json_column::<RushPlanState>(r, 0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for mut state in plans {
        state.course_order.retain(keep);
        state.locked_codes.retain(keep);
        state.done_codes.retain(keep);
        state.excluded_codes.retain(keep);
        state.class_ranks.retain(|code, _| keep(code));
        put_rush(db, &state)?;
    }
    // Keep saved trial snapshot immutable even when courses are removed from the current plan.
    let snap_codes: BTreeSet<String> = snapshot(db, id)?
        .map(|s| s.entries.into_iter().map(|e| e.code).collect())
        .unwrap_or_default();
    if let Some(mut state) = audit(db, id)? {
        state.items.retain(|code, _| keep(code) || snap_codes.contains(code));
        state.extra_codes.retain(keep);
        put_audit(db, &state)?;
    }
    Ok(())
}

impl Db {
    pub fn remove_codes(
        &mut self,
        id: &str,
        codes: &[String],
        expected: Option<&str>,
    ) -> Result<WatchlistDetail> {
        let tx = Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        checked_term(&tx, id, expected)?;
        let removed: BTreeSet<_> = codes.iter().map(|c| normalize_code(c)).collect();
        for code in &removed {
            tx.execute(
                "DELETE FROM watchlist_codes WHERE watchlist_id=?1 AND code=?2",
                params![id, code],
            )?;
            tx.execute(
                "DELETE FROM watchlist_picks WHERE watchlist_id=?1 AND code=?2",
                params![id, code],
            )?;
        }
        prune(&tx, id, &removed)?;
        touch_watchlist(&tx, id, &now())?;
        let detail = self.watchlist_detail(id)?;
        tx.commit()?;
        Ok(detail)
    }

    pub fn duplicate_watchlist(&mut self, source: &str, name: &str) -> Result<WatchlistSummary> {
        let tx = Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        let term = checked_term(&tx, source, None)?;
        let id = insert_watchlist(&tx, name)?;
        tx.execute("UPDATE watchlists SET term_id=?2,group_name=(SELECT group_name FROM watchlists WHERE id=?3) WHERE id=?1",params![id,term,source])?;
        tx.execute(
            "INSERT INTO watchlist_codes(watchlist_id,code,note,added_at)
            SELECT ?1,code,note,added_at FROM watchlist_codes WHERE watchlist_id=?2",
            params![id, source],
        )?;
        tx.execute("INSERT INTO watchlist_picks(watchlist_id,code,term_id,jxb_id,updated_at)
            SELECT ?1,code,term_id,jxb_id,updated_at FROM watchlist_picks WHERE watchlist_id=?2 AND term_id=?3",params![id,source,term])?;
        tx.execute("INSERT INTO rush_plans(watchlist_id,term_id,data)
            SELECT ?1,term_id,json_set(data,'$.watchlistId',?1) FROM rush_plans WHERE watchlist_id=?2 AND term_id=?3",params![id,source,term])?;
        let summary = self.watchlist(&id)?;
        tx.commit()?;
        Ok(summary)
    }

    pub fn get_rush_plan(&self, id: &str, term: Option<&str>) -> Result<RushPlanState> {
        let current = checked_term(&self.connection, id, None)?;
        rush(&self.connection, id, term.unwrap_or(&current))
    }

    #[cfg(test)]
    pub fn save_rush_plan(&mut self, state: RushPlanState) -> Result<RushPlanState> {
        self.save_rush_with_pick(state, None)
    }

    pub fn save_rush_with_pick(
        &mut self,
        mut state: RushPlanState,
        pick_code: Option<&str>,
    ) -> Result<RushPlanState> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        checked_term(&tx, &state.watchlist_id, Some(&state.term_id))?;
        if let Some(code) = pick_code {
            let ranks = state.class_ranks.get(code)
                .filter(|_| !state.locked_codes.iter().any(|c| c == code))
                .ok_or(AppError::Input("无法变更首选班次。"))?;
            Self::write_pick(&tx, &state.watchlist_id, code, &state.term_id,
                ranks.first().map(String::as_str), None)?;
        }
        state.updated_at = now();
        put_rush(&tx, &state)?;
        tx.commit()?;
        Ok(state)
    }

    pub fn get_trial_snapshot(&self, id: &str) -> Result<Option<TrialSnapshot>> {
        snapshot(&self.connection, id)
    }

    pub fn delete_trial_snapshot(&self, id: &str) -> Result<()> {
        let tx = Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM trial_snapshots WHERE watchlist_id=?1", [id])?;
        tx.execute("DELETE FROM lottery_audits WHERE watchlist_id=?1", [id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn save_trial_snapshot(
        &mut self,
        id: &str,
        overwrite: bool,
        schedule_texts: &BTreeMap<String, String>,
    ) -> Result<TrialSnapshot> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let term_id = checked_term(&tx, id, None)?;
        if !overwrite && snapshot(&tx, id)?.is_some() {
            return Err(AppError::Input("已有试选快照，请明确确认覆盖后再保存。"));
        }
        let ranks = rush(&tx, id, &term_id)?.class_ranks;
        let entries = {
            let mut stmt = tx.prepare("SELECT c.code,COALESCE(l.name,(SELECT name FROM catalog_lessons
                WHERE term_id=?2 AND code=c.code ORDER BY rowid LIMIT 1),c.code),p.jxb_id,
                COALESCE(NULLIF(l.main_teacher,''),l.teachers,''),COALESCE(l.schedule_text,'')
                FROM watchlist_codes c LEFT JOIN watchlist_picks p ON p.watchlist_id=c.watchlist_id AND p.term_id=?2 AND p.code=c.code
                LEFT JOIN catalog_lessons l ON l.term_id=?2 AND l.code=c.code AND l.jxb_id=p.jxb_id
                WHERE c.watchlist_id=?1 ORDER BY c.rowid")?;
            let rows = stmt.query_map(params![id, term_id], |r| {
                let code: String = r.get(0)?;
                let picked_jxb_id: Option<String> = r.get(2)?;
                let mut backup_jxb_ids = ranks.get(&code).cloned().unwrap_or_default();
                backup_jxb_ids.retain(|v| Some(v) != picked_jxb_id.as_ref());
                let schedule_text = picked_jxb_id
                    .as_ref()
                    .and_then(|jxb| schedule_texts.get(&format!("{term_id}::{jxb}")))
                    .cloned()
                    .unwrap_or(r.get(4)?);
                Ok(TrialSnapshotEntry {
                    code,
                    course_name: r.get(1)?,
                    picked_jxb_id,
                    teacher: r.get(3)?,
                    schedule_text,
                    backup_jxb_ids,
                })
            })?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let state = TrialSnapshot {
            watchlist_id: id.into(),
            term_id,
            saved_at: now(),
            entries,
        };
        put_snapshot(&tx, &state)?;
        tx.execute("DELETE FROM lottery_audits WHERE watchlist_id=?1", [id])?;
        tx.commit()?;
        Ok(state)
    }

    pub fn get_lottery_audit(&self, id: &str) -> Result<Option<LotteryAuditState>> {
        audit(&self.connection, id)
    }

    pub fn save_lottery_audit(
        &mut self,
        mut state: LotteryAuditState,
    ) -> Result<LotteryAuditState> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        checked_term(&tx, &state.watchlist_id, Some(&state.term_id))?;
        let mut codes = plan_codes(&tx, &state.watchlist_id)?;
        if let Some(snap) = snapshot(&tx, &state.watchlist_id)? {
            for entry in snap.entries {
                codes.insert(entry.code);
            }
        }
        if state.items.keys().any(|c| !codes.contains(c)) {
            return Err(AppError::Input("海选核对课号无效。"));
        }
        state.updated_at = now();
        put_audit(&tx, &state)?;
        tx.commit()?;
        Ok(state)
    }

    #[cfg(test)]
    pub fn apply_lottery_audit_to_plan(
        &mut self,
        id: &str,
        add_dropped: bool,
    ) -> Result<LotteryAuditResult> {
        self.apply_lottery_audit_to_plan_with_draft(id, add_dropped, None)
    }

    pub fn apply_lottery_audit_to_plan_with_draft(
        &mut self,
        id: &str,
        add_dropped: bool,
        draft: Option<LotteryAuditState>,
    ) -> Result<LotteryAuditResult> {
        let tx = Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        let state = if let Some(mut incoming) = draft {
            if incoming.watchlist_id != id {
                return Err(AppError::Input("海选核对方案不匹配。"));
            }
            checked_term(&tx, &incoming.watchlist_id, Some(&incoming.term_id))?;
            let mut valid_codes = plan_codes(&tx, id)?;
            if let Some(snap) = snapshot(&tx, id)? {
                for entry in snap.entries {
                    valid_codes.insert(entry.code);
                }
            }
            if incoming.items.keys().any(|c| !valid_codes.contains(c)) {
                return Err(AppError::Input("海选核对课号无效。"));
            }
            incoming.updated_at = now();
            put_audit(&tx, &incoming)?;
            incoming
        } else {
            audit(&tx, id)?.ok_or(AppError::Input("尚未保存海选核对结果。"))?
        };
        let term = checked_term(&tx, id, Some(&state.term_id))?;
        let mut rush = rush(&tx, id, &term)?;
        let snapshot = snapshot(&tx, id)?.filter(|s| s.term_id == term);
        let mut rush_changed = false;
        let mut switched_count = 0;
        let mut added_to_rush_count = 0;
        for (code, item) in state.items {
            let original = snapshot.as_ref().and_then(|s| s.entries.iter().find(|e| e.code == code));
            match item.status {
                LotteryAuditStatus::Switched | LotteryAuditStatus::Matched => {
                    let switched = item.status == LotteryAuditStatus::Switched;
                    let target = if switched {
                        item.actual_jxb_id.ok_or(AppError::Input("请选择换班目标。"))?
                    } else if let Some(pick) = original.and_then(|e| e.picked_jxb_id.clone()) {
                        pick
                    } else {
                        continue;
                    };
                    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM catalog_lessons WHERE term_id=?1 AND code=?2 AND jxb_id=?3)",
                        params![term,code,target], |r|r.get::<_,bool>(0))? {
                        return Err(AppError::Input("留档或换班目标与本学期的开课目录不匹配。"));
                    }
                    insert_codes(&tx, id, &[code.clone()])?;
                    let changed = tx.execute(
                        "INSERT INTO watchlist_picks(watchlist_id,code,term_id,jxb_id,updated_at)
                        VALUES(?1,?2,?3,?4,?5) ON CONFLICT(watchlist_id,code) DO UPDATE SET
                        term_id=?3,jxb_id=?4,updated_at=?5 WHERE term_id<>?3 OR jxb_id<>?4",
                        params![id, code, term, target, now()],
                    )?;
                    if switched {
                        switched_count += changed;
                    }
                    for list in [&mut rush.done_codes, &mut rush.locked_codes] {
                        if !list.contains(&code) {
                            list.push(code.clone());
                            rush_changed = true;
                        }
                    }
                    if rush.class_ranks.get(&code).and_then(|r| r.first()) != Some(&target) {
                        let ranks = rush.class_ranks.entry(code).or_insert_with(|| {
                            original.map(|e| e.backup_jxb_ids.clone()).unwrap_or_default()
                        });
                        ranks.retain(|id| id != &target);
                        ranks.insert(0, target);
                        rush_changed = true;
                    }
                }
                LotteryAuditStatus::Dropped => {
                    tx.execute(
                        "DELETE FROM watchlist_picks WHERE watchlist_id=?1 AND code=?2 AND term_id=?3",
                        params![id, code, term],
                    )?;
                    if add_dropped {
                        insert_codes(&tx, id, &[code.clone()])?;
                        let mut changed = false;
                        if let Some(entry) = original.filter(|e| e.picked_jxb_id.is_some()) {
                            rush.class_ranks.entry(code.clone()).or_insert_with(|| {
                                rush_changed = true;
                                entry.picked_jxb_id.iter().chain(&entry.backup_jxb_ids).cloned().collect()
                            });
                        }
                        if !rush.course_order.contains(&code) {
                            rush.course_order.push(code.clone());
                            changed = true;
                        }
                        if rush.locked_codes.contains(&code) {
                            rush.locked_codes.retain(|c| c != &code);
                            rush_changed = true;
                        }
                        let prev_done = rush.done_codes.len();
                        rush.done_codes.retain(|c| c != &code);
                        let prev_excl = rush.excluded_codes.len();
                        rush.excluded_codes.retain(|c| c != &code);
                        if rush.done_codes.len() != prev_done || rush.excluded_codes.len() != prev_excl {
                            changed = true;
                        }
                        if changed {
                            added_to_rush_count += 1;
                        }
                    }
                }
                _ => {}
            }
        }
        if added_to_rush_count > 0 || rush_changed {
            rush.updated_at = now();
            put_rush(&tx, &rush)?;
        }
        let before = plan_codes(&tx, id)?.len();
        let extras = state
            .extra_codes
            .iter()
            .map(|s| normalize_code(s))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        insert_codes(&tx, id, &extras)?;
        let added_extra_count = plan_codes(&tx, id)?.len() - before;
        touch_watchlist(&tx, id, &now())?;
        let detail = self.watchlist_detail(id)?;
        tx.commit()?;
        Ok(LotteryAuditResult {
            detail,
            switched_count,
            added_extra_count,
            added_to_rush_count,
        })
    }
}
