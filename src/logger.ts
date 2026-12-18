import fs from "node:fs";
import path from "node:path";
import type { LogLevel } from "./models.js";

const LEVEL_ORDER: Record<LogLevel, number> = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
  CRITICAL: 50,
};

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warning(message: string): void;
  error(message: string): void;
  child(scope: string): Logger;
}

export interface LogSink {
  level: LogLevel;
  fileStream?: fs.WriteStream;
  silent?: boolean;
}

const defaultSink: LogSink = { level: "INFO" };

export function configureLogging(outputDir: string, level: LogLevel = "INFO"): LogSink {
  fs.mkdirSync(outputDir, { recursive: true });
  closeLogging();
  defaultSink.level = level;
  defaultSink.silent = false;
  defaultSink.fileStream = fs.createWriteStream(path.join(outputDir, "tender_monitor.log"), {
    flags: "a",
    encoding: "utf8",
  });
  return defaultSink;
}

export function closeLogging(): void {
  if (defaultSink.fileStream) {
    defaultSink.fileStream.end();
    defaultSink.fileStream = undefined;
  }
}

export function createLogger(scope: string, sink: LogSink = defaultSink): Logger {
  const emit = (level: LogLevel, message: string): void => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[sink.level]) return;
    const line = `${new Date().toISOString()} [${level}] ${scope}: ${message}`;
    if (!sink.silent) {
      if (level === "ERROR" || level === "CRITICAL") {
        process.stderr.write(line + "\n");
      } else {
        process.stdout.write(line + "\n");
      }
    }
    if (sink.fileStream) {
      sink.fileStream.write(line + "\n");
    }
  };

  return {
    debug: (msg) => emit("DEBUG", msg),
    info: (msg) => emit("INFO", msg),
    warning: (msg) => emit("WARNING", msg),
    error: (msg) => emit("ERROR", msg),
    child: (childScope) => createLogger(childScope, sink),
  };
}
