import { config } from "../config.js";
import { createApp } from "./app.js";

if (!process.env.API_TOKEN) {
  throw new Error("Missing environment variable: API_TOKEN");
}

createApp().listen(config.port, () => {
  console.log(`Ferry API listening on http://localhost:${config.port}`);
});
