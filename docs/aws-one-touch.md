# One fingerprint per AWS session

`aws-vault` can ask for Touch ID each time a program reads an AWS profile.
`aws-session-once` asks once, then gives the same temporary session to every
program that needs it until five minutes before it expires.

Put it in front of the existing `credential_process` command in
`~/.aws/config`, which this repository does not manage:

```ini
[profile herbert-bedrock]
region = eu-west-1
credential_process = /Users/<user>/.nix-profile/bin/aws-session-once /usr/local/bin/aws-vault --biometrics exec --no-session --json herbert-bedrock-role
```

- The session length comes from `duration_seconds` on the role profile, up to
  the role's own maximum.
- Programs that ask at the same moment share one prompt, and share its refusal.
  A later request asks again. An unanswered prompt gives up after two minutes.
- `aws-session-once --forget` deletes the stored session.

## Trade-off

The session is stored unencrypted in the macOS per-user temporary folder,
readable only by this user, like the AWS CLI's own session cache. Until it
expires, any program running as this user can use it without a fingerprint, so
use this only for a narrow role. Permanent keys are never stored; they stay in
the `aws-vault` keychain.

This does not help when nobody is there to renew an expired session.
