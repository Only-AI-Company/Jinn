import { expect, it } from "vitest";
import { electronTestEnvironment } from "./acceptance/harness/launchApp";

it("isolates fresh Electron profiles from existing and future provider credentials", () => {
  const env = electronTestEnvironment({
    PATH: "/usr/bin", JINN_CHROME_PATH: "/test/chrome", HOME: "/host/home",
    TYPESAFE_API_KEY: "fixture", FUTURE_VENDOR_TOKEN: "fixture", AWS_PROFILE: "host",
    ELECTRON_RENDERER_URL: "http://localhost:1234", JINN_HOME_DIR: "/host/jinn",
  });
  expect(env).toEqual({ PATH: "/usr/bin", JINN_CHROME_PATH: "/test/chrome" });
});
