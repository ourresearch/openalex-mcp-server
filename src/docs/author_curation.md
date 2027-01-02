# Author Curation

OpenAlex assigns [authors](/data/authors/) to works automatically, but sometimes we get things wrong.
Author curation lets you fix that: sign in, tell us what's wrong, and we'll make the change.

> [!claude]
> You can do almost all of this in conversation, no code (not the current institution yet): *"Remove the works on my OpenAlex profile that aren't mine, and add these three DOIs."* Claude claims the profile if needed, submits the curations and tracks them. Your own profile only. Set up once: [Using OpenAlex with an AI assistant](/how-to/ai-assistants/).

This page covers the API mechanics; for the self-serve workflow (claiming your profile, split and merge, using AI agents), see [Fixing errors: Authors](/access/fixing-errors/authors/).

## What you can curate

Five corrections are available. The first two correct the authors attributed to a [work](/data/works/); the other three set fields on an author profile. (Site curators can correct more; see [what you can curate](/data/curations/#what-you-can-curate).)

| Action                 | Description                                                |
| ---------------------- | ---------------------------------------------------------- |
| `claim work`           | Assign a misattributed authorship to your profile          |
| `remove from work`     | Detach a work that isn't yours                             |
| `modify display_name`  | Update the `display_name` on your author profile           |
| `modify orcid`         | Set the correct [ORCID](https://orcid.org/) on your profile, or detach a wrong one |
| `modify current_institutions` | Say where you work now, or remove an institution you have left |

## Submitting a curation

Submit curations to:

```bash
POST https://user.openalex.org/curations
```

The endpoint accepts a single JSON object or an array of objects.

Requests are authenticated with your [API key](/api/authentication/), passed as an `Authorization: Bearer <api_key>` header. Owners of a claimed author profile can curate that profile; site curators can curate any profile. Organization owners and curators can curate a profile they have claimed themselves and, at a [member institution](/access/pricing/), the [profiles of its people](/access/fixing-errors/authors/#fixing-a-profile-that-isnt-yours), except for the ORCID and for anything the researcher curated themselves: that gets a `403`. As a person's current institution, they can add or remove only their own institution or part of it.

### Claim a work

"The authorship with name `Smith, J.` on work W4404012345 is me, author A5023888391."

```json
{
  "entity": "works",
  "entity_id": "https://openalex.org/W4404012345",
  "property": "authorships[raw_author_name=\"Smith, J.\"].author.id",
  "action": "replace",
  "value": "https://openalex.org/A5023888391"
}
```

The `property` string anchors the claim to a specific `raw_author_name` from the authorships list in the work. Inside the brackets, the raw author name is wrapped in double quotes and sent byte-for-byte — apostrophes and inner double quotes are not escaped (so a byline like `George "Vern" Yocum` goes in verbatim). The downstream view extracts the name from `property` with this regex, where the capture group is the raw author name:

```
^authorships\[raw_author_name="(.+)"\]\.author\.id$
```

### Remove from work

"Work W4404012345 lists author A5023888391, but that's not me."

```json
{
  "entity": "works",
  "entity_id": "https://openalex.org/W4404012345",
  "property": "authorships.author.id",
  "action": "remove",
  "value": "https://openalex.org/A5023888391"
}
```

The `property` here has no `raw_author_name` anchor — the removal is non-positional and sticky. Every cycle, that author ID is cleared from every authorship on that work, even if the matcher tries to re-attach it.

### Modify display_name

"My author profile A5023888391 should be displayed as `John Smith`, not `J Smith`."

```json
{
  "entity": "authors",
  "entity_id": "https://openalex.org/A5023888391",
  "property": "display_name",
  "action": "replace",
  "value": "John Smith"
}
```

The author's works will be re-synced so the updated name is reflected in the API.

### Modify orcid

OpenAlex records an author's ORCID only when it arrives attached to an authorship in the source metadata, so a researcher who has an ORCID but has never supplied it to a publisher won't have one on their profile. This curation lets them set it themselves.

"My author profile A5023888391 is `https://orcid.org/0000-0002-0889-9220`."

```json
{
  "entity": "authors",
  "entity_id": "https://openalex.org/A5023888391",
  "property": "orcid",
  "action": "replace",
  "value": "https://orcid.org/0000-0002-0889-9220"
}
```

To detach an ORCID that isn't yours, use `remove` — and note that `value` is still the ORCID, the one being detached:

```json
{
  "entity": "authors",
  "entity_id": "https://openalex.org/A5023888391",
  "property": "orcid",
  "action": "remove",
  "value": "https://orcid.org/0000-0002-1825-0097"
}
```

Three things to know about the `value`:

- **The canonical form is the full HTTPS URL** — `https://orcid.org/0000-0002-0889-9220` — matching the form of the live [`orcid`](/data/authors/#orcid) field on an author. The API accepts the friendlier variants too (a bare `0000-0002-0889-9220`, an unhyphenated `0000000208899220`, `http://` or `www.`, a trailing slash) and canonicalizes them for you, but the stored value is always the full HTTPS URL.
- **The check digit is verified at submission.** An ORCID carries an ISO 7064 mod-11-2 check character (the last character, which may be `X`). A transposed or mistyped ORCID fails that check and the item is rejected with a `400` rather than being accepted and quietly applied to the wrong profile.
- **`property` is the flat `orcid`**, not `ids.orcid` — ORCID is a top-level author property despite appearing under the `ids` display category.

Like the other author-profile curations, this one is available to the owner of a claimed profile (and to site curators). Setting an ORCID does **not** trigger any automatic merging of profiles that share it.

Setting or removing the primary ORCID also updates [`observed_orcids`](/data/authors/#observed_orcids): the ORCID appears in or drops out of that list right along with `orcid`. The list itself isn't directly curatable; it otherwise reflects only what the profile's works carry.

### Modify current_institutions

[`current_institutions`](/data/authors/#current_institutions) says where an author works now. OpenAlex never fills it in from papers, so it holds only what someone set, and almost nobody has yet. A change shows the next day, in the API and under the author's name on their page.

Most people don't need this request: they can set it [on their author page](/how-to/fixing-authors/#how-do-i-set-my-current-institution).

"I'm author A5023888391, and I work at OpenAlex (I4200000001)."

```json
{
  "entity": "authors",
  "entity_id": "https://openalex.org/A5023888391",
  "property": "current_institutions",
  "action": "add",
  "value": "https://openalex.org/I4200000001"
}
```

To take an institution off the list, send the same thing with `remove`:

```json
{
  "entity": "authors",
  "entity_id": "https://openalex.org/A5023888391",
  "property": "current_institutions",
  "action": "remove",
  "value": "https://openalex.org/I4200000001"
}
```

- **One institution per curation.** The list can hold several, up to 10. There is no `replace`: to change jobs, `remove` the old one and `add` the new one.
- **`value` is the institution's OpenAlex ID.** Any institution in OpenAlex works, even one on none of the author's papers. An ID that was merged into another is saved as the one it was merged into.
- **The newest curation of an institution wins,** except that a member institution's curator can't undo what the author set or removed: that gets a `403`.
- **A curator can add their institution** only while it is among the person's last known institutions. They can remove it at any time, also after the person has moved.

A successful request returns `201` with the saved curation:

```json
{
  "id": "cur-9Fw3RtYxQ7nL",
  "user_id": "user-4kZ8mQ2xVb7N",
  "user_name": "Casey M",
  "entity": "works",
  "entity_id": "https://openalex.org/W4404012345",
  "property": "authorships[raw_author_name=\"Smith, J.\"].author.id",
  "value": "https://openalex.org/A5023888391",
  "previous_value": "https://openalex.org/A5100412345",
  "action": "replace",
  "created": "2026-05-13T12:34:56Z",
  "status": "pending",
  "is_applied": false,
  "applied_at": null,
  "superseded_by": null,
  "walden": null
}
```

`previous_value` is what the live data showed when you submitted (here, the author the authorship was matched to). [`status`](/data/curations/#status), [`superseded_by`](/data/curations/#superseded_by) and [`walden`](/data/curations/#walden) track what happens to the curation next. The response also carries the status checker's own fields (`last_checked_at`, `next_check_at`, `check_count`, `last_observed`, `last_check_error`).

Submitting the same curation twice (matching `user_id`, `entity`, `entity_id`, `value`, `action`) returns the existing row rather than creating a duplicate.

## Who can curate

Curation actions are recorded against the signed-in OpenAlex user account that submits them. Every curation row carries that `user_id`, so the audit trail of "who claimed what" is preserved in the source database even though it is not surfaced on the public API.

## When changes appear

Claims and removals apply on the next nightly refresh of the pipeline, which starts at 03:00 UTC each day and publishes during that day. So changes usually appear within one to two days; search results update first, single-work pages a few hours later. Name, ORCID and current institution changes apply at the daily rebuild of author profiles, which starts at 12:00 UTC. The profile shows them then, and a new name or ORCID reaches each of the author's works one nightly refresh later. See [When corrections go live](/how-to/when-corrections-go-live/).

## How it flows under the hood

The pipeline has four steps. The first two live in the OpenAlex users API (Heroku Postgres); the last two live in the OpenAlex data warehouse (Databricks / Delta).

1. **Save the request to public.curations**

   The `POST /curations` request lands as one row in the `public.curations` Postgres table on the OpenAlex users API.

2. **Split into views by curation type**

   Views in the users-api Postgres database split `public.curations` into one view per curation type:

   - `work_author_claim_curations`
   - `work_author_remove_curations`
   - `author_display_name_curations`
   - `author_orcid_curations` (set) and `author_orcid_removals` (detach)
   - `author_current_institution_curations`

3. **Copy into the data warehouse**

   Databricks jobs copy each view into a Delta table: claims and removals during each nightly works update (which starts at 03:00 UTC), name, ORCID and current institution curations at the start of the daily rebuild of author profiles (12:00 UTC).

   - `openalex.works.work_author_claim_curations`
   - `openalex.works.work_author_remove_curations`
   - `openalex.authors.author_names_curations` (the latest display name per author)
   - `openalex.authors.author_orcid_curations` (the ORCID set, and the ORCID detached, per author)
   - `openalex.authors.author_current_institutions` (one row per author and institution that stands)

4. **Lay the curations over the computed data**

   No step writes a curation into the tables the matcher builds. Each run lays the curations over them instead, so a curation keeps applying however the matcher changes its mind, and deleting a curation undoes it at the next run.

   **Work curations.** After author matching, the view `openalex.works.work_authors_curated` serves every authorship in `openalex.works.work_authors` with its curated author:

   - A **claim** sets the author at the matching `(work_id, raw_author_name)`. If several claims name the same byline, the latest wins.
   - A **remove** serves no author wherever the removed author sits on that work, unless the same author claimed the work again later.

   `CreateWorkAuthorships` reads the view, so the work is rebuilt and re-exported to the search index that night. A curation of a work that was later merged into another follows it to the work it was merged into.

   **Author curations.** `CreateAuthors` serves the curated display name or ORCID in place of the computed one, and the current institutions as they were set. Authors whose name or ORCID changed are queued, so the next nightly works update rebuilds their works with it.
