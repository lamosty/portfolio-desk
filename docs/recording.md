# Recording the desk

The recording view is a partial mask. It hides euro amounts and share or contract counts, but
dollar figures, company names, dates and anything written in notes, plans and answers stay
visible. Anything you publish (videos, screenshots, talks) is captured from the demo on made-up
data, never from your own desk:

```sh
DESK_DEMO=1 DESK_WEB_PORT=4747 bun run src/web/server.ts
```

Use the recording view only for a private recording of your own desk, such as one for an adviser
you trust, and read this list before each one.

## Before you record

1. Turn on the recording view: open your site with `?view=recording` added to the address. It
   lasts six hours in that browser. `?view=normal` turns it off.
2. Check that it is on. The Portfolio page should show your value as €•••, and order lines on the
   first page should read "Buy 2% of your portfolio in …" with no share count.
3. Know what it doesn't hide. Dollar amounts stay visible, because share prices and strikes are
   dollars too. Scroll the Book, the plan, the notes and any Ask answer you will show, and look
   for a dollar amount of your own money.
4. Check the chats. In the lead conversation and in Telegram, scroll the part you will show and
   look for amounts, share counts and the account number. Answers use weights by default, but
   older ones may not. When in doubt, ask a fresh question on camera.
5. Hide the board header or sidebar that shows your name or email (Coplora or any other board).
   If you can't, crop it out in the edit.
6. Never put these on screen: the data folder, broker statements, raw account output, the private
   config, the terminal environment, your password manager, address-bar suggestions and
   notifications. Turn on Do Not Disturb.
7. For the "how it works" parts, record the demo on made-up data:
   `DESK_DEMO=1 DESK_WEB_PORT=4747 bun run src/web/server.ts`.

## After you record

8. Turn the view off with `?view=normal`.
9. Before you publish, watch the cut at full resolution and pause on every screen with numbers.
