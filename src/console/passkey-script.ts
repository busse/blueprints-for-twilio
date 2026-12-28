// The console's one script, served at /console/passkey.js. The content
// security policy allows scripts from this origin only ('self'), with no
// inline script and no eval, so this file is the whole of the console's
// JavaScript.
//
// It runs the WebAuthn ceremony for a form marked data-passkey="get" (sign
// off on a decision) or data-passkey="create" (add a passkey). The server
// put every value it needs in the form's data attributes and in hidden
// inputs. The script asks the browser for a passkey, writes the response
// into the hidden inputs, and submits the form as an ordinary post, so it
// needs no fetch and the policy needs no connect-src. Without this script,
// or without passkey support, the form's button stays hidden and the
// status line explains why.

import { html } from "hono/html";

export const PASSKEY_SCRIPT_PATH = "/console/passkey.js";

/** The one script element in the console. It has a src and no body. */
export const PasskeyScriptTag = () => html`<script src="${PASSKEY_SCRIPT_PATH}" defer></script>`;

export const PASSKEY_SCRIPT = `"use strict";
(function () {
  function decode(text) {
    var padded = text.replace(/-/g, "+").replace(/_/g, "/");
    while (padded.length % 4) padded += "=";
    var binary = atob(padded);
    var bytes = new Uint8Array(binary.length);
    for (var index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  function encode(buffer) {
    var bytes = new Uint8Array(buffer);
    var binary = "";
    for (var index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
    return btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }
  function ids(text) {
    return (text || "").split(" ").filter(Boolean).map(function (id) {
      return { type: "public-key", id: decode(id) };
    });
  }
  function put(form, name, value) {
    var input = form.elements.namedItem(name);
    if (input) input.value = value;
  }
  function getOptions(data) {
    return {
      publicKey: {
        challenge: decode(data.challenge),
        rpId: data.rpId,
        timeout: Number(data.timeout),
        userVerification: "required",
        allowCredentials: ids(data.credentials)
      }
    };
  }
  function createOptions(data) {
    return {
      publicKey: {
        challenge: decode(data.challenge),
        rp: { id: data.rpId, name: data.rpName },
        user: { id: decode(data.userHandle), name: data.userName, displayName: data.userDisplayName },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        attestation: "none",
        timeout: Number(data.timeout),
        excludeCredentials: ids(data.credentials)
      }
    };
  }
  function fill(form, kind, credential) {
    var response = credential.response;
    put(form, "credential_id", encode(credential.rawId));
    put(form, "client_data", encode(response.clientDataJSON));
    if (kind === "get") {
      put(form, "authenticator_data", encode(response.authenticatorData));
      put(form, "signature", encode(response.signature));
      put(form, "user_handle", response.userHandle ? encode(response.userHandle) : "");
    } else {
      put(form, "attestation_object", encode(response.attestationObject));
    }
  }
  var forms = document.querySelectorAll("form[data-passkey]");
  Array.prototype.forEach.call(forms, function (form) {
    var data = form.dataset;
    var button = form.querySelector("[data-passkey-start]");
    var status = form.querySelector("[data-passkey-status]");
    if (!button || !status) return;
    if (!window.PublicKeyCredential || !navigator.credentials) {
      status.textContent = data.unsupported;
      return;
    }
    status.textContent = data.ready;
    button.hidden = false;
    button.addEventListener("click", function () {
      button.disabled = true;
      status.textContent = data.waiting;
      var kind = data.passkey;
      var request = kind === "get" ? navigator.credentials.get(getOptions(data)) : navigator.credentials.create(createOptions(data));
      request.then(function (credential) {
        if (!credential) throw new Error("no credential");
        fill(form, kind, credential);
        status.textContent = data.sending;
        form.submit();
      }).catch(function () {
        status.textContent = data.failed;
        button.disabled = false;
      });
    });
  });
})();
`;
