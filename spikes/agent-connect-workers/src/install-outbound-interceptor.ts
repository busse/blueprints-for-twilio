// Imported first by the Worker entry so the interceptor is in place before
// any SDK module evaluates.

import { respondWithFakeTwilio } from "./fake-twilio.js";
import { installOutboundInterceptor } from "./outbound-interceptor.js";

installOutboundInterceptor(respondWithFakeTwilio);
