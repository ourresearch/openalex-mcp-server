# Authors

OpenAlex assembles [author](/data/authors/) profiles algorithmically: it takes the author names on hundreds of millions of works and decides which names refer to the same real person. Modern disambiguation is very good, but at this scale it's never perfect — works get attached to the wrong profile, one person ends up split across duplicates, names display wrong.

> [!claude]
> You can do almost everything on this page in conversation, with no API key (not the current institution yet; set that on your author page): *"Make my OpenAlex author profile accurate"* with your CV attached. Set up once: [Using OpenAlex with an AI assistant](/how-to/ai-assistants/); the mechanics below still apply to what it submits.

Authors are the big self-serve exception to the [ticket-based default](/access/fixing-errors/): **you can fix your own profile yourself, by claiming it.**

## Claim your profile

1. Sign in at [openalex.org](https://openalex.org) (create a free account if you don't have one).
2. Go to your author page: search for your name and open the best match.
3. Click **Claim** near the top of the page.

**Sometimes we do it for you.** When you create an account and there's no doubt which profile is yours, we claim it for you and send you an email. That takes two things: the email address of your account is printed on two or more papers, all on one profile, and the profile has your name. Not you? The email has a link to unclaim it.

There are three ways to prove the profile is yours. The first two are usually instant.

- **A university email on your account.** If any verified email on your account is from a university, a research institute or a government agency, your claim is usually approved right away. At some universities, the claim window shows **Check my email** instead: click it, and within a few minutes we compare your email with the profile, which must be at that university now. At these universities the email alone isn't always enough. If it isn't, the claim window then asks for one of your papers instead, and **Check my email** doesn't come back for that profile. Your account can have several emails: keep your current one and add your university email in [Settings](https://openalex.org/settings). This is by far the easiest way.
- **ORCID.** If the profile carries your ORCID iD, click **Link your ORCID** in the claim window and sign in to ORCID. Your claim is approved right away. Or link your ORCID in [Settings](https://openalex.org/settings/profile): if a profile carries your iD, we claim it for you.
- **One of your papers that shows your email.** Otherwise, send a link to a paper or preprint on this profile that lists the email address of your OpenAlex account (its DOI is enough). The paper must be on the profile you are claiming, with you as an author. A web page alone is not enough, not even your page on a university's website: anyone who can edit a page can put any name on it. Anyone can type any name into an account; the email is the one thing we have checked.

We check every link automatically, usually within a few minutes. Some claims pass with no link at all: when your email is public on the profile's ORCID record, or printed in one of the profile's papers. If we can't approve a claim, we email you what would work and you can send a new link. Every claim is decided automatically; none waits for a person. Once approved, you own the profile and can curate it. To give a profile up, choose **Unclaim** in the **⋮** menu of the Author profile row in [Settings](https://openalex.org/settings/profile) ([how](/how-to/fixing-authors/#how-do-i-unclaim-a-profile)). From the next day the API shows the profile as claimed ([`is_claimed`](/data/authors/#is_claimed) is `true`). That yes or no is all it shows: never who claimed it, when, or your account.

## What you can fix

Every correction is a [curation](/data/curations/) — an auditable record of who changed what, when. On a profile you've claimed, you can:

- **Add missing works** — search by title, paste a DOI or OpenAlex ID, or upload your CV and we'll match the works in it. (Adds are capped at 1,000 per rolling 24 hours; removals are uncapped.)
- **Remove works that aren't yours** — including in bulk.
- **Remove a wrong name** — if a name variant on your profile isn't you, removing it detaches every work carrying that name.
- **Change your display name** — the name shown on your profile.
- **Say where you work now.** Your [current institution](/data/authors/#current_institutions) shows under your name. OpenAlex never fills it in from your papers, so it's empty until you or your institution sets it ([how](/how-to/fixing-authors/#how-do-i-set-my-current-institution)).
- **Set or correct your ORCID** (API only). This records the ORCID and makes it your match key for future works; it doesn't move existing works or merge profiles. A wrong ORCID on one of your *papers* is the publisher's record and is corrected with them, not here; see [ORCID](/data/authors/orcid/) and [the how-to](/how-to/fixing-authors/#a-paper-shows-the-wrong-orcid-for-me-can-i-fix-it).

Everything else on a profile — alternate names, affiliations and last known institutions, topics, citation metrics — is *derived* from its works, so you don't (and can't) edit those directly: fix which works belong to you and the rest follows. That cuts both ways: removing a work or a name variant also removes whatever those works alone were contributing, such as an institution that appeared only on them. (Wrong institution showing on one of your works? That's an [affiliation-matching fix](/access/fixing-errors/affiliations/), not an author fix.) The full picture: [Authors § A profile is built from its works](/data/authors/#a-profile-is-built-from-its-works).

Curations don't apply instantly: each one is **pending** until the next data refresh picks it up, and your changes are typically live within about two days ([what updates when](/how-to/when-corrections-go-live/)). You can track (and cancel) your pending curations from your account.

## Split and merge

The two classic disambiguation failures are **duplicates** (your works spread across two or more profiles) and **wrong merges** (someone else's works mixed into yours). There's no separate merge or split button — both are fixed by moving works, and the moves do the whole job:

- **Merge duplicates.** Say profiles A and B are both you, and you've claimed A. Add all of B's works to A (the CV upload makes this fast). Once its last work has moved, the emptied profile B is **deleted** (unless someone has claimed it): its page and API record say "not found", and it doesn't redirect to A.
- **Split out someone else's works.** If another person's works have been merged into your profile, remove them. A removed work leaves your profile for good, but it isn't moved to another profile automatically: author matching only runs on new works. Its real author can add it to their own profile once it's claimed.

## Using AI agents

The curation API is designed to be agent-legible, and it authenticates with nothing but your [API key](/api/authentication/) — which means you can hand the whole cleanup to an [AI agent](/access/agents/) instead of clicking through it yourself. Give an agent your key and a prompt like:

```
Here's my CV (attached) and my OpenAlex author ID (A5023888391).
Add my missing works, remove the ones that aren't mine, and set my
display name to "J. García-Martínez". Use the OpenAlex curation API;
docs at help.openalex.org/api/author-curation/.
```

The agent reads your profile, submits the corrections as curations (a `POST` to `/curations` with `Authorization: Bearer <api_key>`), and can poll their status until they're applied. See [Author Curation](/api/author-curation/) for the API mechanics.

## Fixing a profile that isn't yours

Claiming is for your own profile. There are two ways to fix someone else's.

**Your institution is a [member](/access/pricing/).** Its organization's owners and curators can fix the profiles of the institution's people, with nothing to claim. Sign in and open the person's author page: the same tools a profile's owner has are there, to add and remove works, remove a wrong name, and change the display name. You can also [set your institution as their current one](#set-your-peoples-current-institution).

- *Whose profiles:* those with your institution, or one that is part of it, among the profile's last known institutions ([`last_known_institutions`](/data/authors/#last_known_institutions)), whether or not the researcher has claimed the profile.
- *The researcher comes first:* they can change anything you did, and you can't change what they did themselves. If they took a paper off their profile, it stays off, even if you add it again; the same goes for a paper they added, a name they chose and a current institution they set or removed.
- *Limits:* 1,000 edits per person per rolling 24 hours, adds, removals, names and current institutions together. Only the researcher can change the ORCID.
- *Who:* an owner of your organization gives someone the **Curator** role in [Settings > Members](https://openalex.org/settings/org-members).

### Set your people's current institution

A member institution's owners and curators can say that someone works there now.

1. Sign in and open the person's author page.
2. Under their name, click **Add** followed by your institution's name, for example **Add Example University**.

There's nothing to search: you can only add your own institution, or a part of it that is already among the person's last known institutions. The change shows the next day. Until then it's marked **pending**, and **Cancel** takes it back.

To remove your institution when someone leaves, click the trash can next to it. You can still do this after their papers place them somewhere else. To do it with code, see [Author Curation](/api/author-curation/#modify-current_institutions).

You can't remove another institution, and you can't change what the person set or removed themselves.

### If your institution isn't a member

The quickest win is getting your researchers to claim their own profiles: [`/authors?filter=last_known_institutions.lineage:I136199984,is_claimed:false`](https://api.openalex.org/authors?filter=last_known_institutions.lineage:I136199984,is_claimed:false) lists the profiles at an institution that nobody has claimed yet (put your institution's ID in place of `I136199984`). For one profile, the quickest fix is for the researcher to claim their profile and correct it: send them [the steps to claim their profile](/how-to/fixing-authors/#how-do-i-claim-my-profile). If they can't, [send us a ticket](https://openalex.org/contact) with the profile's OpenAlex ID and the works that are wrong or missing: we check each change against the record, and make the ones we can confirm. Errors in the works themselves (a wrong date, type or open-access status) still go through a [ticket](/access/fixing-errors/works/).
