# Changelog

## Unreleased

**Connect buttons for AI assistants**
- Settings has **Connect Claude**, **Connect ChatGPT** and **Connect Gemini** buttons under AI assistants. Claude opens with everything filled in; ChatGPT and Gemini get the address copied and the steps listed.
- Assistants that sign in with a client secret keep their refresh token when they refresh, as Google asks for Gemini. Others still get a new one each time.

## 1.4.0 (2026-12-21)

**Use Remaivo from AI assistants**
- Add Remaivo to Claude, ChatGPT or another assistant as a custom connector: your Remaivo address followed by `/mcp`. Sign in with your password, pick a profile and choose **Read only** or **Read and make changes**. The [README](README.md#use-it-from-claude-chatgpt-and-other-ai-assistants) has the steps.
- The assistant can answer questions about your money, record and correct transactions, update balances and work with your plans, through the same checks as the app. It can't restore backups.
- Show it a receipt or a payment screenshot and it suggests the category, tags and account from your past activity, and points out anything that looks already recorded.
- See and disconnect assistants from the plug icon on the profiles page. Changing your password disconnects all of them.

**Money that arrives early**
- A transaction can count on a different day from when it happened, such as January's salary paid on 21 December. Balances and Activity follow the real day; Insights, monthly totals and the plan count it on its own day. Set it from the folded **Counts on** line when you add or correct a transaction, up to a year either way.
- Recording a plan payment before its due date does this for you when it falls in an earlier month or plan period: it counts on its due date, and the Record form says so.
- Connected AI assistants do the same: tell one your salary came early and it records it today, counting toward the month it belongs to.

**Editing transactions**
- Editing a transaction now changes it in place, and **Delete transaction** removes it. Balances, budgets, spare change, bucket splits and linked plan payments update as if it had been entered that way, or never entered. Deleting a paid plan payment makes that payment due again.
- Corrections no longer leave hidden copies behind; existing copies are removed when you update, which keeps backups smaller. They never counted towards balances or reports.

**Subcategories**
- A category can hold subcategories, one level deep: Food › Groceries, Food › Delivery. Set it with **Inside** when you add or edit a category.
- A bucket on a main category covers its subcategories; a bucket can also cover a single subcategory.
- In Insights, click a main category to see how its spending splits across its subcategories. Filtering by a main category includes them.

**Tags**
- Optional labels that cut across categories, such as *Essential*, *Discretionary* or *Trip*. Create them in **Settings → Tags**; Remaivo comes with none.
- A transaction can carry any number of tags. Pick them from the folded **Tags** line when you add or correct a transaction, a recurring plan or a pay-later plan; scheduled payments pass their plan's tags on.
- A bucket can cover only tagged purchases, such as *Food, tagged Essential*.
- Filter Activity and Insights by a tag or by *No tags*, and see spending by tag in Insights.
- Tags archive and restore from the Archive manager, and backups include them.

**Categories and colours**
- Forms pick a category from coloured pills, like tags. Picking a main category shows only it and its subcategories; tap it again to see them all.
- **Settings → Categories** lists expenses and income separately, with each category's subcategories underneath. **＋ Sub** adds one.
- Colour pickers suggest a fresh set of eight colours each time they open, and **↻** shows another set.

**Spending chart**
- The chart on Overview now opens on **Vs pace**: how far your spending is above or below even pace, day by day. **Total** still shows the running total, now shaded green below pace and red above. Your choice is remembered.
- The scale fits your target, so small gaps are easy to see.

**Activity**
- A row at the bottom counts every transaction that matches your filters, not just the ones on the page, with the net total. Mixed lists also show money in, out and moved to savings or investments.

**Insights signals**
- **Strongest signals** spans the full width, shows up to eight signals and is easier to read on phones.
- A category signal shows both periods' totals and a tree of how each subcategory moved, including subcategories with nothing this period. Click one to filter Insights to it.
- **Concentration** also shows the single top category and top description.
- On wide screens signals sit in two columns, and subcategory bars and amounts line up.

**Spare change**
- Each purchase on your spending account now moves its round-up to savings straight away, as its own "Spare change" transfer. There is no waiting pot, sweep or sweep threshold any more; anything still waiting is moved to savings when you update.
- A round-up is a normal transaction: editing or deleting the purchase leaves it alone, so change it yourself if needed.
- In Greek, the spare-change summary and settings, and the note shown when you change a transaction's type, read properly again instead of showing question marks.

**Updating**
- Cloudflare: open your copy on GitHub and press **Sync fork**; Cloudflare redeploys by itself. Render: **Manual Deploy → Deploy latest commit**. At home: run the three update lines from the [Docker guide](docs/setup-docker.md). Your data stays, and Remaivo updates its database by itself.
- This release changes the database in several steps, so press **Download backup** in Settings before you update, just in case.

## 1.3.0 (2026-11-04)

**Backups you can restore**
- **Download backup** in Settings now saves every profile in one file, with each profile's name, colour and icon. Your password isn't included.
- **Restore from a backup** shows the backup's date and what would change for each profile, then asks you to confirm. Your current data downloads first, in case you chose the wrong file.
- A restore replaces only the profiles in the file. If anything goes wrong, nothing changes.
- Earlier exports can still be restored, one profile at a time, and a backup also restores onto a new install.

**Payment calendar**
- **Plan → Upcoming** has a new Calendar view of the current plan period. Each day shows its payments and what your plan expects to have left afterwards, using the same estimate as Budget pace.
- Days turn amber when the plan is running low and red when they go over it. Open a payment to record, reschedule or skip it.

**Phones**
- The Plan tabs are now Allocations, Upcoming and Schedules, so all three fit without scrolling.

**Updating**
- Cloudflare: open your copy on GitHub and press **Sync fork**; Cloudflare redeploys by itself. Render: **Manual Deploy → Deploy latest commit**. At home: run the three update lines from the [Docker guide](docs/setup-docker.md). Your data stays, and nothing needs changing in the database.

## 1.2.0 (2026-11-04)

**Themes**
- Two new themes: **Sand**, warm paper tones with a terracotta accent, and **Obsidian**, a true-black theme for night. Pick them in Settings → Appearance. They also apply to the sign-in and profile pages and the phone's status bar.
- The dark themes no longer use purple. Midnight's links, buttons, icons and chart lines are now sky blue, and Obsidian's are amber.

**Updating**
- Cloudflare: open your copy on GitHub and press **Sync fork**; Cloudflare redeploys by itself. Render: **Manual Deploy → Deploy latest commit**. At home: run the three update lines from the [Docker guide](docs/setup-docker.md). Your data stays, and your chosen theme is kept.

## 1.1.1 (2026-10-20)

**Looks the same everywhere**
- The profile picker, sign-in pages and the installed app now follow your theme (Indigo, Ocean or Midnight), including the phone's status bar and the splash screen. No more green bars, white edges or a white flash when opening the app in dark mode.
- The profile picker uses icon buttons instead of text, and the top-left of the app shows your profile card; tap it to switch profile.
- Leftover greens from the old design are gone.

**Greek**
- The whole interface is now in Greek when Greek is chosen, including sign-in, profiles, statuses, charts, scheduled payments and error messages.

**Phones**
- Side-by-side fields in forms stay aligned when a label wraps, dropdowns get the full width so their choice isn't cut off, and the close button no longer covers fields while you scroll.
- The transaction type tabs no longer overlap in Greek.

**Accounts**
- Bank, wallet and custom accounts call their limit an *overdraft limit*; credit cards keep *credit limit*. Savings, cash and investment accounts no longer show a limit.

**Updating**
- Cloudflare: open your copy on GitHub and press **Sync fork**; Cloudflare redeploys by itself. Render: **Manual Deploy → Deploy latest commit**. At home: run the three update lines from the [Docker guide](docs/setup-docker.md). Your data stays and the database updates itself.

## 1.1.0 (2026-10-19)

**Profiles**
- Share your Remaivo password with up to four other people. After signing in, everyone picks their profile ("Who's using Remaivo?"), and each profile has its own accounts, plans, history and settings.
- A new profile starts with the full setup: opening balances, accounts and an optional plan.
- Profile cards can be customised with a name, a colour and an icon, and edited at any time.
- Switch profile from the sidebar or from Settings, on any device. Switching on one device doesn't affect another.
- Existing sign-ins stay signed in as the owner; the database updates itself.

**Installing**
- Docker and Render installs now build Remaivo from this repository instead of downloading a published image, so they no longer depend on GitHub Actions. Home installs use `docker build` straight from GitHub; see the [Docker guide](docs/setup-docker.md).

## 1.0.0 (2026-10-14)

The first public release. Remaivo is a single-owner personal finance app you run yourself, on Cloudflare (free) or with Docker.

**Running your own**
- Deploy to Cloudflare in one click, or run the Docker image on Render, a home server, a NAS or a Raspberry Pi (amd64 and arm64).
- One owner, one password. You choose it on your first visit with a one-time setup code from the server's logs, so a fresh public address can't be claimed by someone else. A `REMAIVO_PASSWORD` setting can be used instead.
- The database updates itself on startup; no migration commands.
- Step-by-step guides for first-timers: [Cloudflare](docs/setup-cloudflare.md) and [Docker](docs/setup-docker.md).

**In the app**
- Accounts with opening balances and balance adjustments; credit cards entered as the amount owed.
- Activity with search, filters, transfers, savings and investment contributions.
- An optional spending Plan (monthly, payday, weekly or fortnightly) with adaptive, even or weighted pacing, daily and weekly allowances, and buckets that cover several categories.
- Scheduled payments: repeating every N days/weeks/months/years, one-off payments, pay-later installments, reschedule, skip (with confirmation) and record with the actual amount paid.
- Track only mode for recording money in and out without a plan.
- Insights with range-aware comparisons, and an Accounts report with a net worth bridge.
- Savings goals, investment valuations and a spare-change round-up.
- Archive manager, JSON export, English and Greek, light and dark themes, and a phone layout that installs to the home screen.
