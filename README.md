TG Web Fetcher

A privacy-focused Chrome Extension for downloading photos, videos, and media directly from Telegram Web K.

Developer: NCL-Tony

Status: Active development 🛠️

License: GNU General Public License v3.0 (GPLv3)

⚠️ Heads Up!

This project is currently under active development.

Photo and video downloading work smoothly, while file downloads and batch processing are still being refined. Think of this as an early, functional preview rather than a polished 1.0 release.

💡 Why TG Web Fetcher?

Downloading media from Telegram Web shouldn't be a hassle. Existing tools are often hard to find, locked behind subscriptions, or force you to share your Telegram login credentials with a third-party server.

This extension takes a much simpler, privacy-first approach: everything runs directly in your browser.

TG Web Fetcher works right inside Telegram Web K—no third-party servers, no account sharing, no fees. Just a straightforward tool to save your media locally.

🔒 Privacy First

Your privacy is the core reason this project exists. Here is what that means in practice:

No Passwords: Never asks for your Telegram password.

No Session Theft: Never requests or exports your session tokens.

100% Local: All media processing happens directly inside your browser.

No Middleman Servers: No developer-operated proxy servers handle your files.

No Accounts or Fees: No required sign-ups, no subscriptions, no paywalls.

Zero Tracking: No analytics, telemetry, or hidden trackers built in.

Scoped Access: Network requests are restricted strictly to Telegram Web.

Open Source: The code is public so anyone can inspect and verify how it works.

Note: No software is completely unhackable. Open-sourcing the code ensures complete transparency so the community can audit, review, and improve it together.

🧩 How It Works

[001.webm](https://github.com/user-attachments/assets/ce7145ee-0185-4f12-a240-a9496b50dedf)

🚀 Quick Start (Installation)
1. Download or clone this repository to your computer.
2. Open Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** using the toggle in the top-right corner.
4. Click **Load unpacked** and select the extension folder.
5. Open Telegram Web K and start downloading!

TG Web Fetcher operates quietly as a Chrome Extension while you use Telegram Web K. It intercepts media streams as Telegram loads them and gives you clean, simple download controls.

Key technical mechanisms:

Fetch & XHR interception

Blob & MediaSource handling

Stream URL parsing & local buffer handling

In-browser download queues & batch harvesting

No external servers are involved—your browser does all the heavy lifting.

📦 Current Features

📷 Photo Downloading

Save photos from Telegram Web K with a single click.

Note: Photos are fetched at the maximum resolution supported by the browser client. Getting higher raw resolutions would require breaking out of the web client into Telegram's native protocol, which is outside the scope of v1.x.

🎥 Video Downloading

Full support for video downloads. The extension hooks into Telegram's streaming mechanisms to reconstruct and save video files directly in your browser.

📥 Download Queue

No need to save files manually one by one. Queue up multiple items and let the extension process them systematically.

⚡ Batch Downloading (In Progress)
Automatically pull media across chat histories. It works, but still has a few edge cases under active refinement:

Unhandled file types can occasionally pause a batch process.

Unusually large or complex chat histories require further real-world testing.

⚠️ Known Limitations

Because this project is in active development, keep these points in mind:

Occasional File Failures: Certain file formats or network glitches may cause a download to fail. If this happens, retry the download or submit an issue on GitHub.

Batch Interruptions: Encountering an unsupported file type can sometimes interrupt batch downloading.

Telegram Updates: Changes to Telegram Web K may temporarily impact compatibility until an update is pushed.

🗺️ Roadmap (v1.x)

🎯 Core Stability

[x] Photo downloading

[x] Video downloading

[x] Local browser processing

[x] Download queue

[x] Telegram Web K integration

[x] Scoped network allowlist

[x] Removed unnecessary downloads permission

[ ] Improved file download handling

[ ] Reliable batch recovery when downloads stall

[ ] Better edge-case handling for media detection

[ ] UI and error feedback polish

⚡ Batch Engine

[x] Basic media harvesting

[x] Queue-based processing

[x] Cross-conversation batch controller

[ ] Resilient error handling for failed downloads

[ ] Smooth handling for large download queues

🚫 Scope & Boundaries

To keep this project safe and focused, it will never:

Attempt to bypass Telegram's encryption

Collect private user data, passwords, or session tokens

Act as a third-party login service

Send your media to external servers

It is strictly a local tool designed to help you download your media safely.

💰 Support the Project

Hi, I'm NCL-Tony, the solo developer behind TG Web Fetcher! 👋

I maintain this project independently in my spare time. Financial support helps me dedicate more continuous time to squash bugs, maintain compatibility as Telegram updates, and build out new privacy-focused tools.

If TG Web Fetcher saves you time, any contribution is deeply appreciated!

🪙 Monero (XMR)

You can support development directly via Monero:
88qDkD6jyStiAj17NDXCcUfa1U2NzppPdQ8Jq36XArSk92rU2Rwsk2nWPy4jSLkX5wQQQK4y7pxVBc7Wicxmec8vKYibtLJ

*Note: Donations are voluntary contributions to support open-source development. They do not represent the purchase of Telegram accounts, data, or guaranteed software features.*
