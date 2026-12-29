// Prints the running stack's service role key, for make dev and the checks before
// make test. The value is a local one, made for this computer.

import { localStack } from "./local";

try {
  console.log(localStack().serviceRoleKey);
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exit(1);
}
