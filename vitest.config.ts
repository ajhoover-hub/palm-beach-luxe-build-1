import path from "path";
import react from "@vitejs/plugin-react-swc";
import { defineConfig } from "vitest/config";

// Preferences-page tests must see the build this repository produces:
// no VITE_SUPABASE_URL and no VITE_SUPABASE_PUBLISHABLE_KEY.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "jsdom",
    environmentOptions: {
      jsdom: {
        url: "https://bmbpalmbeach.com/unsubscribe",
      },
    },
  },
});
