'use strict';

/**
 * Redacts capability tokens in URL paths and query strings before logging.
 */
function redactPath(input) {
  if (typeof input !== 'string' || !input) return '';
  let out = input
    .replace(/(\/signed-pdf\/)([^/?#]+)/gi, '$1[redacted]')
    .replace(/(\/sign\/)([^/?#]+)/gi, '$1[redacted]')
    .replace(/(\/review\/)([^/?#]+)/gi, '$1[redacted]');

  out = out.replace(
    /([?&](?:token|confirm_token|session_id|api_key|key)=)([^&#]+)/gi,
    '$1[redacted]'
  );

  return out;
}

module.exports = { redactPath };
