# `send-customer-mail`: design

Free text sent through generic mail tools cannot be held to rules. This tool takes parts, builds the mail itself and
refuses what breaks the rules. The README section of the same name lists the call, the verdicts and the finding codes.

## Two kinds of data

The repository holds knowledge about language only: `data/language.json` (apology words, ways of promising a time,
markers that tell five languages apart). Everything about the company that runs the server is read at runtime from a
private directory named by `MS365_MCP_CUSTOMER_MAIL_DIR`, and never committed:

| File             | Holds                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `company.json`   | Internal domains, the do-not-disclose list, sign-off names, signature traces, who decides.          |
| `templates.json` | Greeting and closing per language and kind, body style, the alert sentence.                         |
| `signature.json` | Mailbox, the texts the signature must contain, and which image file replaces which image address.   |
| the HTML file    | The signature block exactly as approved. The tool only swaps image addresses for `cid:` references. |
| `*.png`          | The signature images.                                                                               |

`test/helpers/fake-pack.ts` is a complete made-up example. The files are checked strictly on every call: a missing
file, an unknown key or an empty do-not-disclose list refuses the call (`MISSING_COMPANY_DATA`), because a rule that
is silently off is worse than no mail. Edits take effect on the next call.

To check a real directory before deploying it, with example mails and the codes they must raise in `cases.json`
beside the data:

```bash
CUSTOMER_MAIL_PACK_CHECK=/path/to/directory npx vitest run test/customer-mail-pack-check.test.ts
```

In the word lists a word ending in `*` matches any ending; matching never starts inside a word or after a hyphen, so
a hyphenated product name that ends in a listed word is left alone.

## One call

1. Validate the input; unknown fields are refused. Only the boolean `false` for `dryrun` sends.
2. Load the private directory. Anything missing: `ESCALATE`, nothing is read or written.
3. On a real send, refuse if another real send to the same people is running.
4. Read the whole thread (every page); for a new mail, the last 14 days of sent mail and the drafts on that subject to
   those people. If it cannot be read, `FAILED`: rules that cannot be checked count as broken.
5. Compose from the parts and templates, then lint. A dry run or any error ends here, having written nothing.
6. Make the draft (a reply draft keeps the quoted history), set exactly the asked recipients, attach the images that
   are not already there.
7. Read the draft back. Wrong recipients, a missing signature text or a missing image: delete the draft, send nothing.
8. Send once. Never retry.
9. Find the copy in Sent Items by its id or internet message id (up to six looks) and read it back.
10. Write one log line: outcome, mailbox, kind, language, number of recipients, message id. No subject, body or
    address; the request URLs the Graph client would normally log are left out.

## Choices

- **Signature.** Images are attached inline, so they show without loading remote content. The content id carries a
  hash of the picture, so a reply does not attach a second copy and a changed picture gets a new id. The signature
  check counts against what the quoted history already holds, so an old signature further down cannot pass for ours.
- **Quoted history.** A reply quotes what it answers, so every recipient outside the company must have sent or
  received that mail already.
- **Our mails.** Apologies, earlier news and duplicates are counted over what any of us wrote to these recipients, not
  over what we wrote to others about them.
- **Time.** A time of day is refused even with a promise: a promise is registered with a date only. Naming a coming day
  is read as a commitment unless the sentence is about the past, asks the customer for something or states payment or
  claim terms. It passes only with a date no later than the day named and a named person; the tool echoes the promise
  and the caller registers it.
- **`REWRITE` and `ESCALATE`.** Wording faults go back to the caller; only missing news, a missing answer, an empty
  mail, an unsent twin or a broken server need a person. Both carry the alert.
- **Not knowing.** If Graph refuses the send with a 4xx and the draft is still a draft, nothing went (`FAILED`). A copy
  that is found but cannot be read is reported as sent and unchecked. Any other doubt is `SEND_UNVERIFIED`; the draft
  is left alone, nothing is retried, and the same text is refused while that draft exists.

## Limits

- The lint matches words and patterns. It can miss a rephrased promise or disclosure, and it can stop an innocent
  sentence (the caller then rephrases).
- Language detection counts marker words. Short or mixed mails are left alone; Norwegian and Danish are the closest
  pair.
- The lock against two simultaneous sends holds within one server process.
- Graph behaviour is tested against an in-memory stand-in (`test/helpers/fake-mailbox.ts`). Immutable ids, reply
  drafts, `uniqueBody` in listings, inline images and finding the sent copy are proven against Exchange only live: run
  a dry run on a real thread first, then one real send.
