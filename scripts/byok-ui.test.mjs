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
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: savedStorage });
      client.clear();
    }
  } finally {
    await server.close();
  }
});
