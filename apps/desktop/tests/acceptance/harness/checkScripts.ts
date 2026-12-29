import { afterAll, afterEach } from "vitest";
import { checkScriptFailures } from "./scriptedModel";

afterEach(checkScriptFailures);
afterAll(checkScriptFailures);
