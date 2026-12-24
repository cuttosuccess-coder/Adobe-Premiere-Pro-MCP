import { readFileSync } from "node:fs";

// package.json is the one place the server version is set. The panel's copy is
// in cep/js/version.js and cep/CSXS/manifest.xml; a test keeps them the same.
export const SERVER_VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

// Raise this only when the messages between server and panel change in a way an
// older copy cannot handle.
export const PROTOCOL_VERSION = 1;

export interface Compatibility {
  status: "match" | "different" | "incompatible" | "unknown";
  message: string;
}

export function compareVersions(panel: { version: string; protocol: number } | null): Compatibility {
  if (!panel) {
    return {
      status: "unknown",
      message: "The panel did not report a version, so it is older than 1.1.0. Existing tools work, but the CTS timeline tools need the updated panel.",
    };
  }
  const major = (v: string) => v.split(".")[0];
  if (panel.protocol !== PROTOCOL_VERSION || major(panel.version) !== major(SERVER_VERSION)) {
    return {
      status: "incompatible",
      message: `Panel ${panel.version} and server ${SERVER_VERSION} are not compatible. Update both from the same copy of the project.`,
    };
  }
  if (panel.version !== SERVER_VERSION) {
    return {
      status: "different",
      message: `Panel ${panel.version} and server ${SERVER_VERSION} are different versions. They can work together, but update both from the same copy of the project.`,
    };
  }
  return { status: "match", message: `Panel and server are both ${SERVER_VERSION}.` };
}
