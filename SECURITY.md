# Security policy

Mail Relay is a personal project, provided as is and without warranty under the [MIT License](LICENSE). I use it myself, but I make no promises about it. That includes security: there are no supported versions, no guaranteed response or fix for any report, no timelines and no bounty.

Reports of security problems are still welcome. I read them, and I would rather hear about a problem than not.

## Report a problem privately

Please don't put the details in a public issue, discussion or pull request.

1. On this repository, open **Security** and choose **Report a vulnerability**. This is GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability). Only you and I can see the report.
2. If that option isn't there, open an issue that asks for a private way to reach me and says nothing else about the problem.

A useful report says what someone could do, what they would need to do it and how to reproduce it on an installation of your own. Leave out tokens, app passwords, setup links, callback URLs, real addresses and message content. The [privacy notes](docs/privacy.md) list what to keep out of any report.

I may fix a problem, describe a workaround, or decide to leave it. If I fix it, the fix goes to the main branch. There are no releases, backports or advisories to wait for.

## What a report can cover

The code in this repository: the Worker, its Durable Objects, the dashboard and the setup scripts.

Every relay is a separate installation in its operator's own Cloudflare and Google accounts. I don't host one for anyone else and I can't see, change or repair yours. Test only against a relay you run. Problems in Cloudflare, Google or a mail app belong with those vendors.

## If you run a relay

You are its operator, and keeping it safe and current is up to you. The [deployment guide](docs/deployment.md#update-an-existing-installation) explains how to update, and the [privacy notes](docs/privacy.md) explain what the relay can reach and what it stores. Decide for yourself whether this project is fit for your mail.
