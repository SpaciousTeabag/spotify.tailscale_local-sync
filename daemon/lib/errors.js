/** Error types with enough structure for the CLI and HTTP layers to render nicely. */

export class ConfigError extends Error {
  /**
   * @param {string} message human readable summary
   * @param {string[]} [hints] actionable suggestions
   */
  constructor(message, hints = []) {
    super(message);
    this.name = 'ConfigError';
    this.hints = hints;
  }
}

export class HttpError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} code machine readable error code
   * @param {string} message human readable message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}
