import { buildApp } from "./app.js";
import { loadConfigFile, serverSettings } from "./config.js";

const settings = serverSettings();
const config = loadConfigFile(settings.configPath);
const { app } = await buildApp({
  config,
  dbPath: settings.dbPath,
  adminToken: settings.adminToken,
  logger: {
    level: settings.logLevel,
    redact: ["req.headers.authorization"],
  },
});

if (!settings.adminToken) {
  app.log.warn("GATEWAY_ADMIN_TOKEN is not set: the admin API and dashboard data are disabled");
}

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ host: settings.host, port: settings.port });
app.log.info(
  { config: settings.configPath, models: Object.keys(config.models) },
  "llm-gateway listening",
);
