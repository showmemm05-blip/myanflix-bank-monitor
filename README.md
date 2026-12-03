# MyanFlix Bank Monitor

The Electron app reads incoming KBZPay payment alerts from Samsung phones over USB and submits complete receipts to MyanFlix Bank Match.

## Start on this Mac

Double-click **Start Bank Monitor.command**, or run these commands in this folder.

```sh
npm ci
npm run start:local
```

The local launcher reads the Bank Monitor token from the adjacent backend's `.env`. On another workstation, run `npm start` and enter the MyanFlix API address and monitor token in **Settings**. The backend uses `BANK_EVENTS_TOKEN` and binds it to one desktop. A super admin can reset an old pairing under **Bank monitor** in the admin dashboard.

## Connect the Samsung phones

1. Sign in to the intended KPay account on each phone. Enable USB debugging, connect each phone using a USB data cable, and accept the debugging prompt. The desktop uses Android Platform Tools on the computer.
2. In **Manage phones**, select the **USB phone** and its **KPay receiving account**, then choose **Pair connected phone**. Repeat for each phone. Alerts wait in the queue until their source phone is paired.
3. Keep KPay payment notifications enabled and leave each phone unlocked and signed in. Bank Monitor opens KPay **History**, checks each receipt, and queues its screenshot for MyanFlix. Each phone processes its own receipts one at a time. The dashboard shows when a phone is waiting on a screen or receipt.
4. Bank Monitor automatically checks each paired USB phone on connection and every four minutes while monitoring is active. It opens History from KPay Home and taps a clear spot there, or sends a wake signal if the display is asleep. Use a screen timeout longer than four minutes to keep the screen on between taps. Unlock the phone if Android shows the lock screen.

## Payments

- Each incoming alert has its own row with its receiving account. Use the receiving-account filter above the table to see one account's payments. The queue survives server outages and app restarts.
- A complete alert needs the full Txn ID, amount, and bank receipt time. It is sent automatically to MyanFlix, which checks the last six against pending deposits on the paired account. If a receipt is incomplete, use **Needs attention → Complete receipt**. Open the relevant receipt on the phone and use **Read receipt**, or enter its values.
- With **Paste receipts**, choose the receiving account, then paste one or more incoming receipts separated by a blank line. Use one Txn ID per receipt and the format `YYYY-MM-DD HH:MM:SS` for Yangon bank time.
- The **Bank Match** column in MyanFlix admin shows the latest match. Bank Monitor refreshes stored payments automatically, including deposits submitted after the transfer. Sender details found on a matching receipt prefill **User Deposit Account** when an admin edits it following approval.
- Android can hide notification contents or remove an alert before the desktop reads it. Check KPay transaction history for those payments and alerts that arrived while the USB cable was disconnected.

Run `npm test` for notification parsing, queue and tap checks, and `npm run test:ui` for the Electron flow with two simulated USB phones and a test API.
