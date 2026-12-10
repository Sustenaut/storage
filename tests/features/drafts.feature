Feature: Drafts: documents-drafts, which the docs workflow writes, reviewers read, the approver deletes, and which expire
  The storage service (src/storage.js) with tenants.json's documents-drafts, an
  R2 bucket in memory, and GitHub's OIDC issuer and the team sign-in fake
  services publishing keys made for the tests. "%PDF-1.7 a draft" is stored
  under a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2.

  Background:
    Given a scratch directory
    And the time is "2026-12-05T00:00:00Z"
    And the "GitHub's OIDC issuer" service publishes its test keys
    And the "team sign-in" service publishes its test keys
    And the tenant "documents-drafts" as tenants.json has it
    And the form "draft" holding:
      | field | file      | content                   |
      | file  | draft.pdf | the text %PDF-1.7 a draft |

  Scenario: The docs workflow on main writes a draft, never kept
    Given requests carry a GitHub Actions token for "Sustenaut/docs/.github/workflows/candidate.yml" at "refs/heads/main"
    When I send "POST" to "/documents-drafts/files" with the file "draft"
    Then the answer is 200
    And the answer includes '"kept":false'
    And the bucket's "documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf" has the metadata "by" set to "github:Sustenaut/docs/.github/workflows/candidate.yml@refs/heads/main"

  Scenario Outline: Nothing else writes a draft: <who> at <ref>
    Given requests carry a GitHub Actions token for "<who>" at "<ref>"
    When I send "POST" to "/documents-drafts/files" with the file "draft"
    Then the answer is 403
    And the bucket holds 0 objects

    Examples:
      | who                                             | ref               |
      | Sustenaut/docs/.github/workflows/candidate.yml  | refs/heads/x      |
      | Sustenaut/docs/.github/workflows/candidate.yml  | refs/pull/7/merge |
      | Sustenaut/docs/.github/workflows/review.yml     | refs/heads/main   |
      | Sustenaut/docs                                  | refs/heads/main   |

  Scenario Outline: A person writes no draft either: <roles>
    Given requests carry a team sign-in token for "ann@example.org" with the roles '<roles>'
    When I send "POST" to "/documents-drafts/files" with the file "draft"
    Then the answer is 403
    And the bucket holds 0 objects

    Examples:
      | roles                                        |
      | ["storage-docs-review"]                      |
      | ["storage-documents"]                        |

  Scenario: A draft is never kept, even when its upload asks
    Given requests carry a GitHub Actions token for "Sustenaut/docs/.github/workflows/candidate.yml" at "refs/heads/main"
    And the form "draft" holding:
      | field | file      | content                   |
      | file  | draft.pdf | the text %PDF-1.7 a draft |
      | kept  |           | true                      |
    When I send "POST" to "/documents-drafts/files" with the file "draft"
    Then the answer is 400
    And the answer includes "keeps no file"
    And the bucket holds 0 objects

  Scenario Outline: Only a reviewer reads a draft: <roles>
    Given the bucket already holds:
      | key                                       | content                   | uploaded                 | kept  |
      | documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf | the text %PDF-1.7 a draft | 2026-12-04T00:00:00.000Z | false |
    And requests carry a team sign-in token for "ann@example.org" with the roles '<roles>'
    When I GET "/documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf"
    Then the answer is <status>

    Examples:
      | roles                                        | status |
      | ["storage-docs-review"]                      | 200    |
      | ["storage-documents"]                        | 403    |
      | []                                           | 403    |

  Scenario: The workflow that writes drafts may read back what it wrote, as every tenant's writers may
    Given the bucket already holds:
      | key                                       | content                   | uploaded                 | kept  |
      | documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf | the text %PDF-1.7 a draft | 2026-12-04T00:00:00.000Z | false |
    And requests carry a GitHub Actions token for "Sustenaut/docs/.github/workflows/candidate.yml" at "refs/heads/main"
    When I GET "/documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf"
    Then the answer is 200

  Scenario: The approver deletes a signed draft; it is gone
    Given the bucket already holds:
      | key                                       | content                   | uploaded                 | kept  |
      | documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf | the text %PDF-1.7 a draft | 2026-12-04T00:00:00.000Z | false |
    And requests carry a team sign-in token for "ann@example.org" with the roles '["storage-documents"]'
    When I send "DELETE" to "/documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf"
    Then the answer is 204
    And the bucket holds 0 objects
    When I send "DELETE" to "/documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf"
    Then the answer is 404

  Scenario Outline: Nobody else deletes a draft: <who>
    Given the bucket already holds:
      | key                                       | content                   | uploaded                 | kept  |
      | documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf | the text %PDF-1.7 a draft | 2026-12-04T00:00:00.000Z | false |
    And <who>
    When I send "DELETE" to "/documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf"
    Then the answer is <status>
    And the bucket holds 1 objects

    Examples:
      | who                                                                                                                            | status |
      | requests carry a GitHub Actions token for "Sustenaut/docs/.github/workflows/candidate.yml" at "refs/heads/main"             | 403    |
      | requests carry a team sign-in token for "ann@example.org" with the roles '["storage-docs-review"]'                            | 403    |
      | requests carry the header "Authorization" set to "Bearer ghp_aPersonalToken"                                                    | 401    |
      | requests carry the header "X-Nothing" set to "none"                                                                             | 401    |

  Scenario: A kept file is never deleted, wherever it is
    Given the tenant "documents-drafts" as tenants.json has it, but with:
      """
      {"files": {"types": ["pdf"]}}
      """
    And the bucket already holds:
      | key                                       | content                   | uploaded                 | kept |
      | documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf | the text %PDF-1.7 a draft | 2026-12-04T00:00:00.000Z | true |
    And requests carry a team sign-in token for "ann@example.org" with the roles '["storage-documents"]'
    When I send "DELETE" to "/documents-drafts/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf"
    Then the answer is 409
    And the bucket holds 1 objects

  Scenario: A public tenant's file is never deleted on request: it is cached for good
    Given the tenant "shared" is:
      """
      {"private": false, "delete": ["team:storage-documents"], "files": {"types": ["pdf"]}}
      """
    And the bucket already holds:
      | key                             | content                   |
      | shared/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf | the text %PDF-1.7 a draft |
    And requests carry a team sign-in token for "ann@example.org" with the roles '["storage-documents"]'
    When I send "DELETE" to "/shared/f/a3dcec1361b165684e0d59df8e26d7699b2e2ab01c3abe8e34724649bf636ad2/draft.pdf"
    Then the answer is 405
    And the bucket holds 1 objects

  Scenario: The clean-up removes drafts older than 8 days, though the tenant is private
    Given the bucket already holds:
      | key                                                                                              | content                   | uploaded                 | kept  |
      | documents-drafts/f/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/old.pdf      | the text %PDF-1.7 a draft | 2026-11-26T23:00:00.000Z | false |
      | documents-drafts/f/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/gate.json    | the text {}               | 2026-11-20T00:00:00.000Z | false |
      | documents-drafts/f/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/week.pdf     | the text %PDF-1.7 a draft | 2026-11-27T01:00:00.000Z | false |
    When the clean-up runs at "2026-12-05T00:00:00Z"
    Then the result's "documents-drafts.deleted" is '["documents-drafts/f/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/old.pdf", "documents-drafts/f/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/gate.json"]'
    And the bucket holds:
      """
      documents-drafts/f/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/week.pdf
      """
