/** A job cannot proceed for a reason that retrying will not fix. `code` is stored on the job and shown to the user. */
export class JobError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'JobError';
    this.code = code;
  }
}
