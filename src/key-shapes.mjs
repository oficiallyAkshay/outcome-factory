// What a credential looks like: a service token (sk, ghp, gho, lin_api, xox) or a private key header.
// The outbound screen (an added line stops the push) and the leak scan (a tracked file fails the check) read this one list.
export const KEY_SHAPES = [/\b(sk|ghp|gho|lin_api|xox[bp])[_-][A-Za-z0-9]{16,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];
