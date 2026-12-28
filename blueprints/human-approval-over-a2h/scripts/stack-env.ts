// Prints the running stack's address and keys as shell assignments, for
// make dev. The values are local ones, made for this computer.

import { stackOrExit } from "./local";

const stack = stackOrExit();
console.log(`URL='${stack.apiUrl}'\nANON='${stack.anonKey}'\nSERVICE='${stack.serviceRoleKey}'`);
