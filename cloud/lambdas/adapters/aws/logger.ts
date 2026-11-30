// SPDX-License-Identifier: UNLICENSED
/**
 * Logger port backed by Powertools for AWS Lambda (structured JSON, cold-start and
 * request correlation keys). The core passes only IDs, types and error names.
 */
import { Logger as PowertoolsLogger } from "@aws-lambda-powertools/logger";
import type { Logger } from "../../core/ports.ts";

/** Creates a Powertools-backed logger for `serviceName`. */
export function powertoolsLogger(serviceName: string): Logger {
  const p = new PowertoolsLogger({ serviceName });
  return {
    info: (m, f = {}) => {
      p.info(m, f);
    },
    warn: (m, f = {}) => {
      p.warn(m, f);
    },
    error: (m, f = {}) => {
      p.error(m, f);
    },
  };
}
