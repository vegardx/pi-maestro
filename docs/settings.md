# Settings

Pi-maestro uses Pi's normal global and project `settings.json` files. Project
settings override global settings at the leaf. Invalid values fall back to the
defaults below. Project settings are read only when Pi trusts the project; for
an untrusted project they are ignored, global settings apply, and the session
warns once at start.

```json
{
  "extensionConfig": {
    "maestro": {
      "footer": {
        "placement": "below"
      },
      "bash": {
        "auditor": {
          "enabled": true,
          "tier": "fast",
          "model": null,
          "timeoutMs": 120000,
          "maxTokens": 50000
        },
        "guidance": {
          "exactToolEquivalent": "redirect"
        },
        "policy": {
          "plan": {
            "filesystem-read": "allow",
            "workspace-write": "refuse",
            "host-write": "refuse",
            "remote-read": "allow",
            "remote-write": "refuse",
            "code-execution": "refuse",
            "privileged": "refuse",
            "destructive": "refuse",
            "uncertain": "refuse"
          },
          "auto": {
            "filesystem-read": "allow",
            "workspace-write": "allow",
            "host-write": "confirm",
            "remote-read": "allow",
            "remote-write": "confirm",
            "code-execution": "allow",
            "privileged": "confirm",
            "destructive": "confirm",
            "uncertain": "confirm"
          },
          "hack": {
            "filesystem-read": "allow",
            "workspace-write": "allow",
            "host-write": "allow",
            "remote-read": "allow",
            "remote-write": "allow",
            "code-execution": "allow",
            "privileged": "confirm",
            "destructive": "confirm",
            "uncertain": "allow"
          }
        }
      }
    },
    "smart-compact": {
      "maxSummaryTokens": 8192,
      "maxFileListEntries": 50,
      "compactAt": 0,
      "timeoutMs": 60000
    }
  }
}
```

Each mode/effect value is `allow`, `confirm`, or `refuse`. For commands with
multiple effects, `refuse` wins over `confirm`, which wins over `allow`. Users
may override every Bash mapping; direct `write`, `edit`, and `delete` remain
blocked by the plan-mode tool guard.

The command auditor runs for unresolved plan, ask and auto commands. It assesses
effects and can only make the outcome stricter: it may add effects, but an
unresolved command keeps at least the mode's `uncertain` action whatever the
auditor concludes, so it never authorizes execution. For
an unknown executable it may request distinct help/version probes until the one
overall audit timeout expires. A validated probe executes that PATH binary even
in plan mode, before the final effect decision. Probes run directly without a
shell under a minimal environment with a 5-second/32-KiB bound each;
repository-local executables and arbitrary flags are rejected. This is a
cooperative steering mechanism, not a guarantee that an executable's help mode
is side-effect free.

`tier` is one of `fast`, `light`, `normal`, or `frontier` and resolves through
the configured model roster; `model` may instead bind an exact
`provider/model`. When the Pi host exposes decision (`classifier`) models via
`modelRegistry.classify()`, the auditor tries a decision model first
(preferring `github-copilot/gpt-6-luna-decisions`, then `openai/gpt-6-luna`,
then `github-copilot/microsoft-decision-1`, or any pinned
`bash.auditor.classifierModel`; set `classifierModel: "off"` to skip decision
models) and escalates to the chat auditor only when an unknown bare CLI needs
`--help` probes or the classifier is unavailable. The raw command, intent,
parsed arguments, and bounded probe output are sent unchanged to that model,
which may resolve to a different provider than the seat. Do not place
credentials directly in shell arguments.
A failed, timed-out, malformed, invalid, or repeated probe leaves the assessment
uncertain, so the mode's `uncertain` action applies. Audits and probe results are
not cached.

The Bash classifier and auditor are steering and confirmation mechanisms, not
an OS sandbox. Auto and hack execute allowed commands on the host.

Whole-extension and feature kill switches remain environment-controlled:

```text
PI_EXT_<NAME>=off
PI_DISABLE=extension.feature
PI_ENABLE=extension.feature
```

`PI_DISABLE` wins when the same feature appears in both lists.
