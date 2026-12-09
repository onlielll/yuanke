import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createServer } from "vite";

test("网页版偏好设置提供个人 Key，未连接时课程详情可直接前往设置或原站", async () => {
  const server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const client = new QueryClient();
    const render = (Component, props) => renderToStaticMarkup(React.createElement(
      QueryClientProvider, { client }, React.createElement(Component, props),
    ));
    const { SettingsPage } = await server.ssrLoadModule("/src/pages/SettingsPage.tsx");
    const { CourseDetailDrawer } = await server.ssrLoadModule("/src/components/CourseDetailDrawer.tsx");
    const savedStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
    try {
      const settings = render(SettingsPage, {});
      assert.match(settings, /选课社区 API Key（个人自备）/);
      assert.match(settings, /type="password"/);
      assert.match(settings, /验证并保存/);
      const detail = render(CourseDetailDrawer, { courseId: 123, hasJcourseKey: false });
      assert.match(detail, /去填写我的 API Key/);
      assert.match(detail, /前往选课社区原站查看/);
      assert.doesNotMatch(detail, /正在加载/);
      assert.match(detail, /href="https:\/\/course.sjtu.plus\/course\/123"/);
      const { TeacherProfileModal } = await server.ssrLoadModule("/src/components/TeacherProfileModal.tsx");
      const { SearchPage } = await server.ssrLoadModule("/src/pages/SearchPage.tsx");
      const { StarredPage } = await server.ssrLoadModule("/src/pages/StarredPage.tsx");
      const { ExportDialog } = await server.ssrLoadModule("/src/components/ExportDialog.tsx");
      client.setQueryData(["starred-courses"], []);
      const teacher = render(TeacherProfileModal, { target: { name: "王", teacherId: 17 }, hasJcourseKey: false });
      assert.match(teacher, /href="https:\/\/course.sjtu.plus\/teacher\/17"/);
      for (const html of [teacher, render(StarredPage, {}), ...["course", "teacher"].map(mode =>
        render(SearchPage, { mode, hasJcourseKey: false }))]) {
        assert.match(html, /去填写我的 API Key/);
        assert.doesNotMatch(html, /正在加载|加载失败|请求失败/);
      }
      const catalog = render(SearchPage, { mode: "catalog", hasJcourseKey: false });
      assert.match(catalog, /搜课号/);
      assert.doesNotMatch(catalog, /去填写我的 API Key/);
      const workbook = render(ExportDialog, { open: true, initialTab: "excel",
        selectedCourseIds: [], allCourseIds: [], allCourseCodeCount: 1, selectedCourseCodeCount: 0 });
      assert.match(workbook, /<button(?![^>]* disabled=)[^>]*>导出 Excel<\/button>/);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: savedStorage });
      client.clear();
    }
  } finally {
    await server.close();
  }
});
