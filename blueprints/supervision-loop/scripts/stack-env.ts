// Prints the running stack's anon key, for make dev and the checks before
// make test. The value is a local one, made for this computer.

import { localStack } from "../fakes/local-stack";

try {
  console.log(localStack().anonKey);
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exit(1);
}
