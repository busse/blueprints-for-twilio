// Imported first by the claim test's Worker, so the fake is in place before
// any SDK module evaluates.
import { installFakeTwilio } from "./fake-twilio";

installFakeTwilio();
