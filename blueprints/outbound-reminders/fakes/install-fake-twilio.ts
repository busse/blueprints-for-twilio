// Imported first by the fake-backed Worker, so the fake is in place before
// any SDK module evaluates.
import { installFakeTwilio } from "./twilio";

installFakeTwilio();
