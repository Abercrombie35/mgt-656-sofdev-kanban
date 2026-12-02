# StageCraft sprint board

Adapted from Hrishi's original LEGO City Sprint HTML; same sticky-note layout,
with the local StageCraft proposal and November 13 progress snapshot as an
initial set of suggested stories. Verify the current team repository before
treating those statuses as authoritative.

AI agents can use the board too. Any teammate with write access to this
repository can connect an agent such as Claude Code, signing in with a
personal GitHub token, and ask it to list, add, edit and move cards. The
step-by-step login is under
[MCP server for AI agents](#mcp-server-for-ai-agents) below.

## How collaboration works

GitHub OAuth identifies each person without requesting repository access from
their account. The server checks their current write permission against
`Abercrombie35/mgt-656-sofdev-kanban` on every request. The shared board state is
stored as `stories.json` on the separate `board-data` branch, using GitHub's
file revision to prevent silent conflicting updates. No browser local storage
or separate database is needed. The UI refreshes every 15 seconds.

## Deploy on Vercel

1. Copy these project files into the root of the **Kanban** repository (not
   the StageCraft application repository), and push using your existing
   GitHub permissions. Create a branch named `board-data` from the default
   branch. The first card update will create the data file there.
2. Import that repository at https://vercel.com/new with framework preset
   Other. Deploy once to obtain the stable HTTPS production domain.
3. In GitHub Settings > Developer settings > OAuth Apps, create a new OAuth
   app with the production domain as Homepage URL and the callback
   `https://YOUR-APP.vercel.app/api/board?action=callback`. Generate its secret.
4. In GitHub Settings > Developer settings > Personal access tokens >
   Fine-grained tokens, create a repository-specific token for only
   `mgt-656-sofdev-kanban` granting Contents read/write and Metadata read
   (automatic). Set an expiry and rotate it before expiration.
5. Set these variables in Vercel's production Environment Variables:
   - `GITHUB_CLIENT_ID`
   - `GITHUB_CLIENT_SECRET`
   - `BOARD_GITHUB_TOKEN` (the fine-grained token)
   - `SESSION_SECRET` (at least 32 random characters; e.g. openssl rand -hex 32)
   - `APP_URL` (the stable HTTPS production origin, no query/path)
6. Redeploy. Open the production URL and sign in. Confirm a second accepted
   collaborator can sign in, move a card, and see the same board after refresh.

Do not commit secrets or paste them into chat. These steps require the
repository owner's GitHub and Vercel access.

Run local unit tests with `npm test`. The UI intentionally remains locked
when the authentication and storage backend has not been configured.

## Two-way GitHub issue sync

The source repository is `tkg9/656Final-daunting-horizon`. This is separate
from the existing board's storage-and-auth token. Recommended: configure a
GitHub App with repository **Issues: Read and write**, Metadata read-only,
 no other permissions. Allow installation by other accounts;
the source repository owner must install the app for that repository only.
Set the app's App ID and PEM private key in Vercel production as
`SOURCE_GITHUB_APP_ID` and `SOURCE_GITHUB_APP_PRIVATE_KEY`, then redeploy.
Alternatively, the source repository owner can provision a fine-grained
repository-only token with Issues read/write as `SOURCE_GITHUB_TOKEN`.
Never put those credentials in repository files.

Signed-in collaborators with write permission on the source repository can
create new issues through Kanban. The board saves a pending operation before
sending it; a short lease and unique issue marker support retry and deduplication.
The board synchronizes at login, after changes, every minute while open, and
on the Sync GitHub issues button. Closing/reopening reflects in both systems.
For split stories sharing an issue, every linked card must be Done to close it.
New Kanban-generated issues also synchronize title and description; legacy
issues retain the existing acceptance criteria and board-specific notes.
The provider is not called for writes until the source authorization is set.

### Automatic synchronization while the board is closed

Create a separate 32-byte random webhook secret (for example,
`openssl rand -hex 32`). Add it to the Vercel production environment as
`SOURCE_GITHUB_WEBHOOK_SECRET`. In the StageCraft Kanban Sync GitHub App
settings, enable the webhook, set its URL to
`https://mgt-656-sofdev-kanban.vercel.app/api/board?action=webhook`,
and enter the identical secret. Subscribe to **Issues** events only.
Redeploy Vercel before enabling the webhook. GitHub issue changes now trigger
server-side synchronization without a browser tab; browser polling remains
a fallback. Board edits also attempt server-side synchronization immediately
after being saved.

## MCP server for AI agents

`/api/mcp` is a Model Context Protocol endpoint (stateless Streamable HTTP)
on the same deployment, so an agent such as Claude Code can read and manage
the board. It uses the same storage, validation and issue queue as the web UI.

| Tool | Effect |
| --- | --- |
| `list_cards` | Read-only. All cards, or one column (`stage`), or cards whose linked GitHub issue is assigned to a login (`assignee`). |
| `get_card` | Read-only. One card by id, with its linked issue body. |
| `create_card` | Add a card (`title`; optional `detail`, `points`, `stage`). |
| `update_card` | Change any of title, detail, points or column. |
| `move_card` | Move a card to another column. |
| `delete_card` | Remove a card that is not linked to a GitHub issue. |

### Log in and connect

1. **Check you have access.** You must be a collaborator with write access
   on this repository, the same requirement as for using the board in a
   browser. If you can move cards on the board, you qualify.
2. **Create a token.** On github.com, click your profile picture, then
   Settings > Developer settings > Personal access tokens > Fine-grained
   tokens > Generate new token
   (https://github.com/settings/personal-access-tokens).
   - Token name: anything you will recognize, for example
     `StageCraft board MCP`.
   - Expiration: pick a date.
   - Repository access: leave "Public repositories" (read-only) selected.
   - Permissions: add none.

   Click Generate token and copy it straight away; GitHub will not show it
   again. The token needs no permissions because the board only uses it to
   learn who you are. For the same reason, do not paste in the output of
   `gh auth token` or any other token that can change your repositories.
3. **Connect.** In a terminal, run this with your token pasted in place of
   `<your-token>`:

   ```
   claude mcp add --transport http kanban https://mgt-656-sofdev-kanban.vercel.app/api/mcp --header "Authorization: Bearer <your-token>"
   ```

   To check it worked, run `claude mcp list` and look for `kanban` shown as
   connected, then start Claude Code and ask it to list the cards on the
   kanban board. Any other MCP client that supports Streamable HTTP with a
   custom header connects the same way.
4. **What you will see.** Cards the agent creates say
   `Added by: Your Name (via MCP)` on the board, and every agent edit is
   recorded in the board history as `Update board by @your-login via MCP`.
5. **Revoke or replace the token.** Delete it at
   https://github.com/settings/personal-access-tokens; it stops working
   here within five minutes. To switch to a new one, run
   `claude mcp remove kanban` and repeat step 3 with the new token.
6. **If it does not connect.**
   - `401`: the token is missing, mistyped, expired or deleted. Make a new
     one (step 2) and reconnect (step 5).
   - `403`: your GitHub account does not have write access to this
     repository. Ask the repository owner to add you as a collaborator.
   - `503`: GitHub could not be reached. Wait a minute and try again.

### How sign-in works

There is nothing for the repository owner to configure: no token or
variable is added to Vercel.

- The token is sent to GitHub's `/user` to learn the caller's login, and
  nowhere else. It is never logged or stored; the login is remembered in
  memory for five minutes under a SHA-256 hash of the token.
- Write permission on this repository is checked on every request with the
  board's own credentials, so a token alone grants nothing, and removing a
  collaborator cuts off their agent immediately.

### Behaviour to expect

- Agent edits are committed to `board-data` as
  `Update board by @LOGIN via MCP` with the caller's login, and cards an
  agent creates show `(via MCP)` after the caller's name.
- As in the web UI, a new card is queued to open a GitHub issue in the
  source repository, and moving a linked card into or out of Done queues
  closing or reopening its issue.
- Cards linked to a GitHub issue and the original audited stories cannot be
  deleted, because issue synchronization would add them back. Move them to
  Done instead.

`npm test` exercises the endpoint with the official MCP client against an
in-memory stand-in for GitHub; it never contacts the live board.
