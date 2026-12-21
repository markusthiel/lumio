# Security Policy

## Reporting a vulnerability

Please do **not** report security problems in public issues or pull requests.

Use GitHub's private vulnerability reporting instead:
**[Report a vulnerability](https://github.com/markusthiel/lumio/security/advisories/new)**
(or the "Report a vulnerability" button in the repository's *Security* tab).

Only the maintainers and you can see the report. If you already have a fix, you can prepare it in the temporary private fork that GitHub offers on the advisory, so it is published together with the release.

Helpful to include:

- which part is affected (API route, gallery page, worker, compose setup, …)
- steps to reproduce or a short proof of concept
- the Lumio version (shown under `GET /health`) or commit
- what an attacker could do with it

## Supported versions

Lumio is released continuously. Security fixes go into the **latest release** only; please update to it before reporting. There are no backports to older versions.

## What to expect

- an acknowledgement, usually within a few days
- an assessment and, if confirmed, a fix in a regular release, typically within a few weeks depending on severity
- the advisory is published once the fixed release is out
- credit in the changelog and the advisory, unless you prefer to stay anonymous

Lumio is maintained by a small team, so please allow for some delay around weekends and holidays.

## Scope

In scope: the code in this repository and its default deployment (`docker-compose*.yml`, documented setups).

Out of scope: vulnerabilities in third-party services or images that are not caused by how Lumio uses them, and findings that need an already compromised server or admin account.
