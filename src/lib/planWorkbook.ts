import type { CourseItem, WatchlistSchedulePayload } from "@/types/ipc";

type Cell = string | number;
const header = ["课号", "课程名", "学分", "状态", "教学班", "授课教师", "上课时间", "地点", "社区评分"];

export function planRows(schedule: WatchlistSchedulePayload): Cell[][] {
  const rows: Cell[][] = [];
  for (const entry of schedule.entries) {
    if (!entry.offeredClasses.length) {
      rows.push([entry.code, entry.courseName, entry.credit, "待选班", "", "", "", "", ""]);
    }
    for (const { lesson, picked, matchedCourse } of entry.offeredClasses) {
      rows.push([entry.code, entry.courseName, entry.credit, picked ? "已选" : "备选",
        lesson.jxbmc || lesson.jxbId, lesson.teachers || lesson.mainTeacher, lesson.scheduleText,
        lesson.location, matchedCourse?.rating.score || ""]);
    }
  }
  return rows;
}

export function selectedRows(courses: CourseItem[]): Cell[][] {
  return courses.map(c => [c.code, c.name, c.credit, "勾选课程", "", c.mainTeacher?.name ?? "", "", "", c.rating.score || ""]);
}

// An XLSX file is a ZIP of named XML parts. These small local tables use the
// uncompressed ZIP format, so no compressor or workbook engine is needed.
function zip(parts: Record<string, string>) {
  const encoder = new TextEncoder();
  const files: BlobPart[] = [];
  const directory: ArrayBuffer[] = [];
  let offset = 0;
  for (const [name, xml] of Object.entries(parts)) {
    const filename = encoder.encode(name);
    const body = encoder.encode(xml);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const local = new DataView(new ArrayBuffer(30 + filename.length));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(12, 0x21, true); // DOS date, 1980-01-01
    local.setUint32(14, ~crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, body.length, true);
    local.setUint16(26, filename.length, true);
    new Uint8Array(local.buffer).set(filename, 30);
    files.push(local.buffer, body.buffer);
    const central = new DataView(new ArrayBuffer(46 + filename.length));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer).set(new Uint8Array(local.buffer, 4, 26), 6);
    central.setUint32(42, offset, true);
    new Uint8Array(central.buffer).set(filename, 46);
    directory.push(central.buffer);
    offset += local.byteLength + body.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, directory.length, true);
  end.setUint16(10, directory.length, true);
  end.setUint32(12, directory.reduce((n, part) => n + part.byteLength, 0), true);
  end.setUint32(16, offset, true);
  return new Blob([...files, ...directory, end.buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

export function planWorkbook(rows: Cell[][]) {
  const ns = "http://schemas.openxmlformats.org";
  const sheet = ns + "/spreadsheetml/2006/main";
  const rel = ns + "/officeDocument/2006/relationships";
  const types = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
  const relationship = (kind: string, target: string) =>
    `<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${kind}" Target="${target}"/></Relationships>`;
  const xmlRows = [header, ...rows].map((row, index) => {
    const cells = row.map(value => {
      if (typeof value === "number" && Number.isFinite(value)) return `<c><v>${value}</v></c>`;
      const text = String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return `<c t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
    });
    return `<row r="${index + 1}">${cells.join("")}</row>`;
  });
  return zip({
    "[Content_Types].xml": `<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${types}sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${types}worksheet+xml"/></Types>`,
    "_rels/.rels": relationship("officeDocument", "xl/workbook.xml"),
    "xl/workbook.xml": `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="选课方案" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationship("worksheet", "worksheets/sheet1.xml"),
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${sheet}"><cols><col min="1" max="9" width="20" customWidth="1"/></cols><sheetData>${xmlRows.join("")}</sheetData></worksheet>`,
  });
}
