import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import "./index.css";
import { handlePreloadError } from "./lib/webVersionCheck";

window.addEventListener("vite:preloadError", event => handlePreloadError(event, __APP_BUILD_ID__, window));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      networkMode: "always", // Read local plans and bundled catalogs even when the browser is offline.
      staleTime: 60_000,
      retry: 0,
      refetchOnWindowFocus: false,
    },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>
);
