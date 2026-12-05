import fs from "node:fs";
import path from "node:path";
import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import healthRouter from "./routes/health";
import { createMatSetuRouter } from "./routes/matsetu";
import { logger } from "./lib/logger";
import {
  createInMemoryMatSetuRepository,
  type MatSetuRepository,
} from "./matsetu-store";

function resolveClientDistDir(): string | undefined {
  const candidates = [
    path.resolve(process.cwd(), "artifacts/matsetu/dist/public"),
    path.resolve(process.cwd(), "../matsetu/dist/public"),
    path.resolve(import.meta.dirname, "../../matsetu/dist/public"),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "index.html")));
}

export const createApp = (repository: MatSetuRepository): Express => {
  const app: Express = express();

  app.use(
    pinoHttp({
      logger,
      serializers: {
        req(req) {
          return {
            id: req.id,
            method: req.method,
            url: req.url?.split("?")[0],
          };
        },
        res(res) {
          return {
            statusCode: res.statusCode,
          };
        },
      },
    }),
  );
  app.use(cors());
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  app.use("/api", healthRouter);
  app.use("/api", createMatSetuRouter(repository));

  const clientDistDir = resolveClientDistDir();
  if (clientDistDir) {
    app.use(express.static(clientDistDir));
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api")) {
        return next();
      }
      res.sendFile(path.join(clientDistDir, "index.html"));
    });
  }

  return app;
};

export default createApp(createInMemoryMatSetuRepository());