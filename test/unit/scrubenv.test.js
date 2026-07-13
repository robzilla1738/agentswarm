const { test } = require("node:test");
const assert = require("node:assert");
const { scrubSecretEnv, SECRET_ENV_PATTERN } = require("../../dist/config.js");

test("scrubSecretEnv removes engine-known secret keys", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/user",
    DEEPSEEK_API_KEY: "sk-xxx",
    OPENAI_API_KEY: "sk-yyy",
    TINYFISH_API_KEY: "tf-zzz",
    E2B_API_KEY: "e2b-key",
    NODE_ENV: "production",
  };
  const scrubbed = scrubSecretEnv(env);
  assert.strictEqual(scrubbed.PATH, "/usr/bin");
  assert.strictEqual(scrubbed.HOME, "/home/user");
  assert.strictEqual(scrubbed.NODE_ENV, "production");
  assert.strictEqual(scrubbed.DEEPSEEK_API_KEY, undefined);
  assert.strictEqual(scrubbed.OPENAI_API_KEY, undefined);
  assert.strictEqual(scrubbed.TINYFISH_API_KEY, undefined);
  assert.strictEqual(scrubbed.E2B_API_KEY, undefined);
});

test("scrubSecretEnv removes pattern-matching secret keys", () => {
  const env = {
    PATH: "/usr/bin",
    STRIPE_SECRET_KEY: "sk_live_xxx",
    AWS_SECRET_ACCESS_KEY: "wJalrXUtxxx",
    GITHUB_TOKEN: "ghp_xxx",
    PG_PASSWORD: "hunter2",
    JWT_SECRET: "s3cr3t",
    DATABASE_PASSWORD: "pass123",
    AUTH_TOKEN: "tok_xxx",
    SESSION_COOKIE: "cookie_xxx",
    PRIVATE_KEY: "-----BEGIN...",
    CREDENTIAL_FILE: "/path/to/creds",
    API_KEY: "key_xxx",
    ACCESS_TOKEN: "at_xxx",
    REFRESH_TOKEN: "rt_xxx",
  };
  const scrubbed = scrubSecretEnv(env);
  assert.strictEqual(scrubbed.PATH, "/usr/bin");
  // All secret-pattern keys should be removed
  assert.strictEqual(scrubbed.STRIPE_SECRET_KEY, undefined);
  assert.strictEqual(scrubbed.AWS_SECRET_ACCESS_KEY, undefined);
  assert.strictEqual(scrubbed.GITHUB_TOKEN, undefined);
  assert.strictEqual(scrubbed.PG_PASSWORD, undefined);
  assert.strictEqual(scrubbed.JWT_SECRET, undefined);
  assert.strictEqual(scrubbed.DATABASE_PASSWORD, undefined);
  assert.strictEqual(scrubbed.AUTH_TOKEN, undefined);
  assert.strictEqual(scrubbed.SESSION_COOKIE, undefined);
  assert.strictEqual(scrubbed.PRIVATE_KEY, undefined);
  assert.strictEqual(scrubbed.CREDENTIAL_FILE, undefined);
  assert.strictEqual(scrubbed.API_KEY, undefined);
  assert.strictEqual(scrubbed.ACCESS_TOKEN, undefined);
  assert.strictEqual(scrubbed.REFRESH_TOKEN, undefined);
});

test("scrubSecretEnv preserves non-secret env vars", () => {
  const env = {
    PATH: "/usr/bin:/usr/local/bin",
    HOME: "/home/user",
    USER: "robert",
    SHELL: "/bin/bash",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    TMPDIR: "/tmp",
    NODE_ENV: "production",
    PYTHONPATH: "/opt/python",
    JAVA_HOME: "/usr/lib/jvm",
    PWD: "/home/user/project",
    SHLVL: "2",
    COLOR: "1",
  };
  const scrubbed = scrubSecretEnv(env);
  for (const [k, v] of Object.entries(env)) {
    assert.strictEqual(scrubbed[k], v, `${k} should be preserved`);
  }
});

test("SECRET_ENV_PATTERN does not match false positives", () => {
  const safe = [
    "KEYBOARD_LAYOUT",
    "KEYSTORE_PATH",
    "MONKEY_PATH",
    "PATH",
    "HOME",
    "NODE_ENV",
    "LANG",
    "TERM",
    "SHELL",
    "USER",
    "PWD",
    "TMPDIR",
    "COLOR",
    "PYTHONPATH",
    "JAVA_HOME",
    "NPM_CONFIG_REGISTRY",
    "BROWSER",
    "EDITOR",
    "VISUAL",
    "MANPATH",
    "LSCOLORS",
    "COLORTERM",
  ];
  for (const name of safe) {
    assert.ok(
      !SECRET_ENV_PATTERN.test(name.toUpperCase()),
      `${name} should NOT match SECRET_ENV_PATTERN`
    );
  }
});

test("SECRET_ENV_PATTERN matches common secret names", () => {
  const secrets = [
    "API_KEY",
    "STRIPE_SECRET_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "GITHUB_TOKEN",
    "PG_PASSWORD",
    "DATABASE_PASS",
    "PASSWD",
    "JWT_SECRET",
    "AUTH_TOKEN",
    "SESSION_COOKIE",
    "PRIVATE_KEY",
    "CREDENTIAL_FILE",
    "ACCESS_TOKEN",
    "REFRESH_TOKEN",
    "CLIENT_SECRET",
    "ENCRYPTION_KEY",
    "SIGNING_KEY",
    "MASTER_PASSWORD",
    "DB_PASSWORD",
    "REDIS_PASSWORD",
    "MONGO_PASSWORD",
    "MY_API_KEY",
    "SECRET",
    "TOKEN",
    "PASSWORD",
  ];
  for (const name of secrets) {
    assert.ok(
      SECRET_ENV_PATTERN.test(name.toUpperCase()),
      `${name} should match SECRET_ENV_PATTERN`
    );
  }
});

test("scrubSecretEnv handles empty and undefined values", () => {
  const env = {
    PATH: "/usr/bin",
    EMPTY_KEY: "",
    UNDEFINED_KEY: undefined,
    HOME: "/home/user",
  };
  const scrubbed = scrubSecretEnv(env);
  assert.strictEqual(scrubbed.PATH, "/usr/bin");
  assert.strictEqual(scrubbed.HOME, "/home/user");
  // EMPTY_KEY matches the pattern (ends with _KEY) — should be scrubbed
  assert.strictEqual(scrubbed.EMPTY_KEY, undefined);
});

test("scrubSecretEnv is case-insensitive on env var names", () => {
  const env = {
    api_key: "key1",
    Api_Key: "key2",
    API_KEY: "key3",
    TOKEN: "tok1",
    token: "tok2",
    ToKeN: "tok3",
  };
  const scrubbed = scrubSecretEnv(env);
  assert.strictEqual(scrubbed.api_key, undefined);
  assert.strictEqual(scrubbed.Api_Key, undefined);
  assert.strictEqual(scrubbed.API_KEY, undefined);
  assert.strictEqual(scrubbed.TOKEN, undefined);
  assert.strictEqual(scrubbed.token, undefined);
  assert.strictEqual(scrubbed.ToKeN, undefined);
});
