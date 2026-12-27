# Local wording profile

The wording profile is off until you opt in. While it is off, FedLearn does not write a profile record and does not add wording or conversation-pattern hints to the assistant prompt.

## Commands

`fedlearn style` prints a local preview. The preview shows what would be shared and what stays on this device.

`fedlearn style enable` starts collecting your messages into the local profile. Collection alone does not share words. Words are shared only after `fedlearn style approve <word>`.

`fedlearn style disable` stops collection and sharing. It keeps the local profile, including counts and approved words. It also removes the wording section and the conversation-pattern hints from `.cursor/rules/fedlearn.generated.mdc`. Later MCP results do not include the wording guide.

`fedlearn style reset` deletes this user's local profile and clears the wording section of the generated rules file. It does not delete the rules file, and it does not delete other users' profiles. It does not delete adapter weights or the privacy budget.

On startup, the watcher, the MCP server, and the `fedlearn` CLI remove an old wording section from the generated rules file when sharing is off, or when that section still uses the old format (example sentences, phrases, or the old "never uploaded" text).

## What the shared guide contains

When sharing is on and at least three messages have been collected, the text written to the Cursor rules file and returned by MCP contains only:

- how many of your messages were used
- a note that the text stays on this device and is not sent to a FedLearn federation server
- a note that Cursor rules and MCP tool results include this text in the prompt sent to the assistant's model
- average message length and average sentence length
- punctuation and casing habits, such as lowercase writing, `??`, `!!`, `...`, emoji, a missing final full stop, or a space before a comma
- words you approved, and only those words
- an instruction to mirror the approved words, length, and punctuation in prose, and to keep code, commands, identifiers, and facts correct

The shared guide does not contain example sentences, repeated phrases, message openers, or words you have not approved. Those stay in the local preview.

Conversation-pattern hints, such as "User sends short, direct messages", are written to the rules file only while sharing is enabled.
