# Remaivo

**Know what's left.** Remaivo is a private personal finance app you run yourself: your accounts, everyday spending, bills and savings in one place, with a plan that tells you what you can still spend today.

![Remaivo overview](docs/screenshots/overview.png)

## What it does

- **Accounts:** bank, savings, cash, credit cards and investments, starting from today's real balances.
- **Activity:** record income, spending and transfers; search and filter everything.
- **A spending plan (optional):** a monthly, payday or weekly target. Remaivo paces it into a daily and weekly allowance, protects money in buckets (like *Food*), and holds money aside for upcoming bills.
- **Scheduled payments:** rent, subscriptions, salary, one-off bills and pay-later installments, with reminders and one-tap recording.
- **Insights:** where your money goes, trends and comparisons with earlier periods.
- **Accounts report:** how each account and your net worth changed over a month or year.
- **Savings goals and investments,** including market-value snapshots.
- **Track only mode** if you just want to record money in and out without a plan.
- **Profiles:** up to five people can share one password, each with their own data and a customisable profile card.
- English and Greek, five themes (three light, two dark), works on phones and can be installed to the home screen.

| Plan | Insights |
| --- | --- |
| ![Plan](docs/screenshots/plan.png) | ![Insights](docs/screenshots/insights.png) |

| Accounts | On a phone |
| --- | --- |
| ![Accounts](docs/screenshots/accounts.png) | <img src="docs/screenshots/phone-overview.png" alt="Remaivo on a phone" width="300"> |

| Profiles | Profiles on a phone (Obsidian theme) |
| --- | --- |
| ![Who's using Remaivo?](docs/screenshots/profiles.png) | <img src="docs/screenshots/phone-profiles.png" alt="Profile picker on a phone" width="300"> |

### Themes

Pick a look in **Settings → Appearance**: Indigo, Ocean and Sand are light; Midnight and Obsidian are dark.

![The five Remaivo themes side by side](docs/screenshots/themes.png)

| Sand | Obsidian |
| --- | --- |
| ![Sand theme](docs/screenshots/theme-sand.png) | ![Obsidian theme](docs/screenshots/theme-obsidian.png) |
| <img src="docs/screenshots/phone-sand.png" alt="Sand theme on a phone" width="300"> | <img src="docs/screenshots/phone-obsidian.png" alt="Obsidian theme on a phone" width="300"> |

## Get your own Remaivo

Each Remaivo is protected by one password. Share it with a few people you trust and each of you gets a **profile**, like on a streaming service: pick yours after signing in, and your accounts, plans and history stay separate from everyone else's. Each profile card has its own name, colour and icon. Your data stays in your own account; nobody outside can see it.

| | **Cloudflare** | **Docker** |
| --- | --- | --- |
| Cost | Free | Free at home, about $7/month on Render |
| Your computer needs to be on | No | At home: yes. On Render: no |
| Setup | One button, about 10 minutes | One button (Render) or one command (home) |
| Guide | **[Set up on Cloudflare](docs/setup-cloudflare.md)** | **[Set up with Docker](docs/setup-docker.md)** |

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/StvrvDimitris/remaivo)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/StvrvDimitris/remaivo)

Not sure? Pick **Cloudflare**: it's free, always on, and needs no computer of your own.

On your first visit you choose your password. Because a new server's address may already be public, that first visit also asks for a one-time setup code that only your server's logs show, so nobody else can claim it before you.

## Use it from Claude, ChatGPT, Gemini and other AI assistants

Remaivo is an MCP server, so an AI assistant can read and update your finances for you: "what did I spend on eating out this month?", "add €4.20 coffee from my bank account", "move my gym payment to the 5th".

1. In Remaivo, open **Settings** and press **Connect Claude**, **Connect ChatGPT** or **Connect Gemini** under AI assistants. Claude opens with everything filled in. ChatGPT and Gemini have no such link, so Remaivo copies the address and lists the steps (Gemini adds it under Developer Mode, in a browser). For any other assistant, add a custom connector with your Remaivo address followed by `/mcp`, for example `https://remaivo.you.workers.dev/mcp`.
2. The assistant opens Remaivo. Sign in with your password, pick your profile, and choose **Read only** or **Read and make changes**.

The assistant works as that profile only, through the same checks as the app. It can't restore backups. See and disconnect your assistants from the plug icon on the profiles page (`/auth/connections`). Changing your password disconnects all of them. The assistant's servers must be able to reach your Remaivo, so a home server needs a public address (for example a Cloudflare Tunnel).

## For developers

Both deployment options run the same code: the app is a Cloudflare Worker (vinext, React, D1), and the Docker image runs it on workerd, Cloudflare's open-source runtime, with a local SQLite database.

Use Node.js 22.13 or later and pnpm. Copy `.dev.vars.example` to `.dev.vars` (optionally set a password), then:

```sh
pnpm install
pnpm dev
pnpm test
pnpm lint
pnpm build
```

The UI lives in `app/`; `app/api/finance/route.ts` handles authenticated finance requests. `worker/auth.ts` is the password sign-in and `worker/migrate.ts` brings the database up to date on startup. `db/setup.ts` creates the current Plan for new owners, `db/v3.ts` reconciles the Plan, buckets and scheduled payments, and `db/backup.ts` produces and restores the JSON backup.

`REMAIVO_HOST` picks the Worker config at build time: unset uses `wrangler.jsonc` (the Cloudflare template), `cloudflare` uses `wrangler.cloudflare.jsonc` (your own filled-in copy, which git ignores), and `selfhost` uses `wrangler.selfhost.jsonc` (the Docker image).

The schema is defined in `db/schema.ts` and `db/v3-schema.ts`. Every schema change needs a migration in `cloudflare/migrations/`, which every deployment applies, plus the matching `pnpm db:generate` migration in `drizzle/`, which the tests use. Keep already applied migration files unchanged.

Technical references: [cloudflare/README.md](cloudflare/README.md) and [selfhost/README.md](selfhost/README.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
