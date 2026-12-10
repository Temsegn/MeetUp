// vite.config.ts
import { defineConfig, loadEnv } from "file:///run/media/temesgenmarie/Hard%20Disk/Saudi/Meet/client/node_modules/vite/dist/node/index.js";
import react from "file:///run/media/temesgenmarie/Hard%20Disk/Saudi/Meet/client/node_modules/@vitejs/plugin-react/dist/index.js";
import tailwindcss from "file:///run/media/temesgenmarie/Hard%20Disk/Saudi/Meet/client/node_modules/@tailwindcss/vite/dist/index.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var __vite_injected_original_import_meta_url = "file:///run/media/temesgenmarie/Hard%20Disk/Saudi/Meet/client/vite.config.ts";
var MEDIAPIPE_WASM_DIR = path.resolve(
  path.dirname(fileURLToPath(__vite_injected_original_import_meta_url)),
  "node_modules/@mediapipe/tasks-vision/wasm"
);
function mediapipeWasm() {
  const files = () => fs.readdirSync(MEDIAPIPE_WASM_DIR).filter((f) => /\.(js|wasm)$/.test(f));
  return {
    name: "samtal-mediapipe-wasm",
    configureServer(server) {
      server.middlewares.use("/mediapipe/wasm", (req, res, next) => {
        const name = path.basename((req.url ?? "").split("?")[0]);
        if (!files().includes(name)) return next();
        res.setHeader("Content-Type", name.endsWith(".wasm") ? "application/wasm" : "text/javascript");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        fs.createReadStream(path.join(MEDIAPIPE_WASM_DIR, name)).pipe(res);
      });
    },
    generateBundle() {
      for (const name of files()) {
        this.emitFile({
          type: "asset",
          fileName: `mediapipe/wasm/${name}`,
          source: fs.readFileSync(path.join(MEDIAPIPE_WASM_DIR, name))
        });
      }
    }
  };
}
var CANONICAL_FRONTEND_URL = "http://46.246.120.148:8980";
var vite_config_default = defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const frontendUrl = (env.VITE_FRONTEND_URL || CANONICAL_FRONTEND_URL).replace(/\/+$/, "");
  return {
    plugins: [
      react(),
      tailwindcss(),
      mediapipeWasm()
    ],
    optimizeDeps: {
      // Excalidraw ships ESM that Vite should pre-bundle for the meeting whiteboard
      include: ["@excalidraw/excalidraw"]
    },
    resolve: {
      dedupe: ["react", "react-dom"]
    },
    define: {
      // Excalidraw references process.env in some builds
      "process.env.IS_PREACT": JSON.stringify("false"),
      "import.meta.env.VITE_FRONTEND_URL": JSON.stringify(frontendUrl)
    },
    server: {
      // Allow access from other devices on the network (for mobile testing)
      host: true
    }
  };
});
export {
  vite_config_default as default
};
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsidml0ZS5jb25maWcudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbImNvbnN0IF9fdml0ZV9pbmplY3RlZF9vcmlnaW5hbF9kaXJuYW1lID0gXCIvcnVuL21lZGlhL3RlbWVzZ2VubWFyaWUvSGFyZCBEaXNrL1NhdWRpL01lZXQvY2xpZW50XCI7Y29uc3QgX192aXRlX2luamVjdGVkX29yaWdpbmFsX2ZpbGVuYW1lID0gXCIvcnVuL21lZGlhL3RlbWVzZ2VubWFyaWUvSGFyZCBEaXNrL1NhdWRpL01lZXQvY2xpZW50L3ZpdGUuY29uZmlnLnRzXCI7Y29uc3QgX192aXRlX2luamVjdGVkX29yaWdpbmFsX2ltcG9ydF9tZXRhX3VybCA9IFwiZmlsZTovLy9ydW4vbWVkaWEvdGVtZXNnZW5tYXJpZS9IYXJkJTIwRGlzay9TYXVkaS9NZWV0L2NsaWVudC92aXRlLmNvbmZpZy50c1wiO2ltcG9ydCB7IGRlZmluZUNvbmZpZywgbG9hZEVudiwgdHlwZSBQbHVnaW4gfSBmcm9tICd2aXRlJ1xuaW1wb3J0IHJlYWN0IGZyb20gJ0B2aXRlanMvcGx1Z2luLXJlYWN0J1xuaW1wb3J0IHRhaWx3aW5kY3NzIGZyb20gJ0B0YWlsd2luZGNzcy92aXRlJ1xuaW1wb3J0IGZzIGZyb20gJ25vZGU6ZnMnXG5pbXBvcnQgcGF0aCBmcm9tICdub2RlOnBhdGgnXG5pbXBvcnQgeyBmaWxlVVJMVG9QYXRoIH0gZnJvbSAnbm9kZTp1cmwnXG5cbmNvbnN0IE1FRElBUElQRV9XQVNNX0RJUiA9IHBhdGgucmVzb2x2ZShcbiAgcGF0aC5kaXJuYW1lKGZpbGVVUkxUb1BhdGgoaW1wb3J0Lm1ldGEudXJsKSksXG4gICdub2RlX21vZHVsZXMvQG1lZGlhcGlwZS90YXNrcy12aXNpb24vd2FzbScsXG4pXG5cbi8qKlxuICogU2VsZi1ob3N0IHRoZSBNZWRpYVBpcGUgd2FzbSBydW50aW1lIGF0IC9tZWRpYXBpcGUvd2FzbS8qICh2aXJ0dWFsIGJhY2tncm91bmQpLlxuICogRGV2OiBzZXJ2ZWQgc3RyYWlnaHQgZnJvbSBub2RlX21vZHVsZXMuIEJ1aWxkOiBlbWl0dGVkIGludG8gZGlzdCwgc28gdGhlIHZlcnNpb25cbiAqIGFsd2F5cyBtYXRjaGVzIHRoZSBpbnN0YWxsZWQgQG1lZGlhcGlwZS90YXNrcy12aXNpb24gYW5kIG5vdGhpbmcgaXMgY29tbWl0dGVkLlxuICovXG5mdW5jdGlvbiBtZWRpYXBpcGVXYXNtKCk6IFBsdWdpbiB7XG4gIGNvbnN0IGZpbGVzID0gKCkgPT4gZnMucmVhZGRpclN5bmMoTUVESUFQSVBFX1dBU01fRElSKS5maWx0ZXIoKGYpID0+IC9cXC4oanN8d2FzbSkkLy50ZXN0KGYpKVxuICByZXR1cm4ge1xuICAgIG5hbWU6ICdzYW10YWwtbWVkaWFwaXBlLXdhc20nLFxuICAgIGNvbmZpZ3VyZVNlcnZlcihzZXJ2ZXIpIHtcbiAgICAgIHNlcnZlci5taWRkbGV3YXJlcy51c2UoJy9tZWRpYXBpcGUvd2FzbScsIChyZXEsIHJlcywgbmV4dCkgPT4ge1xuICAgICAgICBjb25zdCBuYW1lID0gcGF0aC5iYXNlbmFtZSgocmVxLnVybCA/PyAnJykuc3BsaXQoJz8nKVswXSlcbiAgICAgICAgaWYgKCFmaWxlcygpLmluY2x1ZGVzKG5hbWUpKSByZXR1cm4gbmV4dCgpXG4gICAgICAgIHJlcy5zZXRIZWFkZXIoJ0NvbnRlbnQtVHlwZScsIG5hbWUuZW5kc1dpdGgoJy53YXNtJykgPyAnYXBwbGljYXRpb24vd2FzbScgOiAndGV4dC9qYXZhc2NyaXB0JylcbiAgICAgICAgcmVzLnNldEhlYWRlcignQ2FjaGUtQ29udHJvbCcsICdwdWJsaWMsIG1heC1hZ2U9MzE1MzYwMDAsIGltbXV0YWJsZScpXG4gICAgICAgIGZzLmNyZWF0ZVJlYWRTdHJlYW0ocGF0aC5qb2luKE1FRElBUElQRV9XQVNNX0RJUiwgbmFtZSkpLnBpcGUocmVzKVxuICAgICAgfSlcbiAgICB9LFxuICAgIGdlbmVyYXRlQnVuZGxlKCkge1xuICAgICAgZm9yIChjb25zdCBuYW1lIG9mIGZpbGVzKCkpIHtcbiAgICAgICAgdGhpcy5lbWl0RmlsZSh7XG4gICAgICAgICAgdHlwZTogJ2Fzc2V0JyxcbiAgICAgICAgICBmaWxlTmFtZTogYG1lZGlhcGlwZS93YXNtLyR7bmFtZX1gLFxuICAgICAgICAgIHNvdXJjZTogZnMucmVhZEZpbGVTeW5jKHBhdGguam9pbihNRURJQVBJUEVfV0FTTV9ESVIsIG5hbWUpKSxcbiAgICAgICAgfSlcbiAgICAgIH1cbiAgICB9LFxuICB9XG59XG5cbmNvbnN0IENBTk9OSUNBTF9GUk9OVEVORF9VUkwgPSAnaHR0cDovLzQ2LjI0Ni4xMjAuMTQ4Ojg5ODAnXG5cbi8vIGh0dHBzOi8vdml0ZWpzLmRldi9jb25maWcvXG5leHBvcnQgZGVmYXVsdCBkZWZpbmVDb25maWcoKHsgbW9kZSB9KSA9PiB7XG4gIGNvbnN0IGVudiA9IGxvYWRFbnYobW9kZSwgcHJvY2Vzcy5jd2QoKSwgJ1ZJVEVfJylcbiAgY29uc3QgZnJvbnRlbmRVcmwgPSAoZW52LlZJVEVfRlJPTlRFTkRfVVJMIHx8IENBTk9OSUNBTF9GUk9OVEVORF9VUkwpLnJlcGxhY2UoL1xcLyskLywgJycpXG5cbiAgcmV0dXJuIHtcbiAgICBwbHVnaW5zOiBbXG4gICAgICByZWFjdCgpLFxuICAgICAgdGFpbHdpbmRjc3MoKSxcbiAgICAgIG1lZGlhcGlwZVdhc20oKSxcbiAgICBdLFxuICAgIG9wdGltaXplRGVwczoge1xuICAgICAgLy8gRXhjYWxpZHJhdyBzaGlwcyBFU00gdGhhdCBWaXRlIHNob3VsZCBwcmUtYnVuZGxlIGZvciB0aGUgbWVldGluZyB3aGl0ZWJvYXJkXG4gICAgICBpbmNsdWRlOiBbJ0BleGNhbGlkcmF3L2V4Y2FsaWRyYXcnXSxcbiAgICB9LFxuICAgIHJlc29sdmU6IHtcbiAgICAgIGRlZHVwZTogWydyZWFjdCcsICdyZWFjdC1kb20nXSxcbiAgICB9LFxuICAgIGRlZmluZToge1xuICAgICAgLy8gRXhjYWxpZHJhdyByZWZlcmVuY2VzIHByb2Nlc3MuZW52IGluIHNvbWUgYnVpbGRzXG4gICAgICAncHJvY2Vzcy5lbnYuSVNfUFJFQUNUJzogSlNPTi5zdHJpbmdpZnkoJ2ZhbHNlJyksXG4gICAgICAnaW1wb3J0Lm1ldGEuZW52LlZJVEVfRlJPTlRFTkRfVVJMJzogSlNPTi5zdHJpbmdpZnkoZnJvbnRlbmRVcmwpLFxuICAgIH0sXG4gICAgc2VydmVyOiB7XG4gICAgICAvLyBBbGxvdyBhY2Nlc3MgZnJvbSBvdGhlciBkZXZpY2VzIG9uIHRoZSBuZXR3b3JrIChmb3IgbW9iaWxlIHRlc3RpbmcpXG4gICAgICBob3N0OiB0cnVlLFxuICAgIH0sXG4gIH1cbn0pXG4iXSwKICAibWFwcGluZ3MiOiAiO0FBQWdWLFNBQVMsY0FBYyxlQUE0QjtBQUNuWSxPQUFPLFdBQVc7QUFDbEIsT0FBTyxpQkFBaUI7QUFDeEIsT0FBTyxRQUFRO0FBQ2YsT0FBTyxVQUFVO0FBQ2pCLFNBQVMscUJBQXFCO0FBTGtMLElBQU0sMkNBQTJDO0FBT2pRLElBQU0scUJBQXFCLEtBQUs7QUFBQSxFQUM5QixLQUFLLFFBQVEsY0FBYyx3Q0FBZSxDQUFDO0FBQUEsRUFDM0M7QUFDRjtBQU9BLFNBQVMsZ0JBQXdCO0FBQy9CLFFBQU0sUUFBUSxNQUFNLEdBQUcsWUFBWSxrQkFBa0IsRUFBRSxPQUFPLENBQUMsTUFBTSxlQUFlLEtBQUssQ0FBQyxDQUFDO0FBQzNGLFNBQU87QUFBQSxJQUNMLE1BQU07QUFBQSxJQUNOLGdCQUFnQixRQUFRO0FBQ3RCLGFBQU8sWUFBWSxJQUFJLG1CQUFtQixDQUFDLEtBQUssS0FBSyxTQUFTO0FBQzVELGNBQU0sT0FBTyxLQUFLLFVBQVUsSUFBSSxPQUFPLElBQUksTUFBTSxHQUFHLEVBQUUsQ0FBQyxDQUFDO0FBQ3hELFlBQUksQ0FBQyxNQUFNLEVBQUUsU0FBUyxJQUFJLEVBQUcsUUFBTyxLQUFLO0FBQ3pDLFlBQUksVUFBVSxnQkFBZ0IsS0FBSyxTQUFTLE9BQU8sSUFBSSxxQkFBcUIsaUJBQWlCO0FBQzdGLFlBQUksVUFBVSxpQkFBaUIscUNBQXFDO0FBQ3BFLFdBQUcsaUJBQWlCLEtBQUssS0FBSyxvQkFBb0IsSUFBSSxDQUFDLEVBQUUsS0FBSyxHQUFHO0FBQUEsTUFDbkUsQ0FBQztBQUFBLElBQ0g7QUFBQSxJQUNBLGlCQUFpQjtBQUNmLGlCQUFXLFFBQVEsTUFBTSxHQUFHO0FBQzFCLGFBQUssU0FBUztBQUFBLFVBQ1osTUFBTTtBQUFBLFVBQ04sVUFBVSxrQkFBa0IsSUFBSTtBQUFBLFVBQ2hDLFFBQVEsR0FBRyxhQUFhLEtBQUssS0FBSyxvQkFBb0IsSUFBSSxDQUFDO0FBQUEsUUFDN0QsQ0FBQztBQUFBLE1BQ0g7QUFBQSxJQUNGO0FBQUEsRUFDRjtBQUNGO0FBRUEsSUFBTSx5QkFBeUI7QUFHL0IsSUFBTyxzQkFBUSxhQUFhLENBQUMsRUFBRSxLQUFLLE1BQU07QUFDeEMsUUFBTSxNQUFNLFFBQVEsTUFBTSxRQUFRLElBQUksR0FBRyxPQUFPO0FBQ2hELFFBQU0sZUFBZSxJQUFJLHFCQUFxQix3QkFBd0IsUUFBUSxRQUFRLEVBQUU7QUFFeEYsU0FBTztBQUFBLElBQ0wsU0FBUztBQUFBLE1BQ1AsTUFBTTtBQUFBLE1BQ04sWUFBWTtBQUFBLE1BQ1osY0FBYztBQUFBLElBQ2hCO0FBQUEsSUFDQSxjQUFjO0FBQUE7QUFBQSxNQUVaLFNBQVMsQ0FBQyx3QkFBd0I7QUFBQSxJQUNwQztBQUFBLElBQ0EsU0FBUztBQUFBLE1BQ1AsUUFBUSxDQUFDLFNBQVMsV0FBVztBQUFBLElBQy9CO0FBQUEsSUFDQSxRQUFRO0FBQUE7QUFBQSxNQUVOLHlCQUF5QixLQUFLLFVBQVUsT0FBTztBQUFBLE1BQy9DLHFDQUFxQyxLQUFLLFVBQVUsV0FBVztBQUFBLElBQ2pFO0FBQUEsSUFDQSxRQUFRO0FBQUE7QUFBQSxNQUVOLE1BQU07QUFBQSxJQUNSO0FBQUEsRUFDRjtBQUNGLENBQUM7IiwKICAibmFtZXMiOiBbXQp9Cg==
