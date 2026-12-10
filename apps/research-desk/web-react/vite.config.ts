import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The Research Desk server to forward /api to: the same DESK_PORT the server uses (default 4321).
const server = `http://127.0.0.1:${process.env.DESK_PORT ?? 4321}`;

// Built files are served by server.ts at /react/. In development (npm run dev), Vite serves the page and forwards
// /api to the Node server. The server only accepts changes (asking, switching models, approvals) from its own
// origin, so the proxy presents the server's origin instead of the dev page's (http://localhost:5173).
export default defineConfig({
	base: "/react/",
	plugins: [react()],
	server: {
		port: 5173,
		proxy: {
			"/api": {
				target: server,
				configure: (proxy) => proxy.on("proxyReq", (request) => request.setHeader("origin", server)),
			},
		},
	},
});
