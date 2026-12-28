// Imported first by the voice test Worker, so the interceptor is in place
// before any SDK module evaluates.

import { installOutboundInterceptor } from "./outbound";

installOutboundInterceptor();
