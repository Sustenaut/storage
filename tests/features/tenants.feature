Feature: tenants.json: who reads and writes each tenant, and what it keeps

  Scenario: Every tenant says whether it is private, so none is public without saying so
    When the tenants of tenants.json without a private flag are looked up
    Then the result is '[]'

  Scenario: The opportunity tenant takes the files the opportunity site needs, read by the opportunity app
    When tenants.json's "opportunity" is read
    Then the result's "private" is "true"
    And the result's "read" is '["k8s:opportunity/app"]'
    And the result's "origins" is '["https://opportunity.sustenaut.eu"]'
    And the result's "files.types" is '["pdf", "pptx", "docx", "png", "jpg", "svg", "csv", "xlsx"]'

  Scenario: The opportunity tenant is written by the opportunity app's pod alone: no GitHub token reads or writes it
    When tenants.json's "opportunity" is read
    Then the result's "write" is '["k8s:opportunity/app"]'
    And the result does not include "editors"
    And the result does not include "repository"

  Scenario Outline: The opportunity tenant's write list takes the opportunity app's account and no other: <principal>
    When "<principal>" is matched against the list '["k8s:opportunity/app"]'
    Then the result is "<matches>"

    Examples:
      | principal               | matches |
      | k8s:opportunity/app     | true    |
      | k8s:opportunity/default | false   |
      | k8s:auth/app            | false   |

  Scenario: The visit-ee tenant keeps photos only
    When tenants.json's "visit-ee" is read
    Then the result does not include "files"

  Scenario: The pdc tenant is public, and only pub-site's deploy writes it: kept signed objects and their reading data, never cleaned
    When tenants.json's "pdc" is read
    Then the result's "private" is "false"
    And the result does not include "repository"
    And the result's "write" is '["github:Sustenaut/pub-site/.github/workflows/deploy.yml@refs/heads/main"]'
    And the result's "files" is '{"types": ["cbor", "json"], "max_bytes": 26214400, "kept": true}'
    And the result does not include "in_use"

  Scenario: The facts tenant is private: people with the storage-corpus role upload, its corpus-objects workflow reads, kept, signed objects only
    When tenants.json's "facts" is read
    Then the result's "private" is "true"
    And the result's "write" is '["team:storage-corpus"]'
    And the result does not include "editors"
    And the result does not include "repository"
    And the result's "read" is '["github:Sustenaut/business-plan/.github/workflows/corpus-objects.yml@refs/heads/main"]'
    And the result's "files.types" is '["cbor"]'
    And the result's "files.kept" is "true"
    And the result does not include "public_types"

  Scenario: The documents tenant is private: people with the storage-documents role upload and read approved renders, kept, none public
    When tenants.json's "documents" is read
    Then the result's "private" is "true"
    And the result does not include "editors"
    And the result does not include "repository"
    And the result does not include "read"
    And the result's "files" is '{"types": ["pdf", "txt"], "max_bytes": 26214400, "kept": true}'
    And the result does not include "public_types"
    And the result's "write" is '["team:storage-documents"]'
    And the result does not include "in_use"

  Scenario: The publet-design tenant is public: people with the storage-documents role upload its design renders, no GitHub token, kept, never cleaned
    When tenants.json's "publet-design" is read
    Then the result's "private" is "false"
    And the result does not include "repository"
    And the result's "files" is '{"types": ["pdf", "txt"], "max_bytes": 26214400, "kept": true}'
    And the result's "write" is '["team:storage-documents"]'
    And the result does not include "in_use"

  Scenario: The sources-public tenant is public, and only business-plan's copy workflow writes it, which reads sources too
    When tenants.json's "sources-public" is read
    Then the result's "private" is "false"
    And the result's "write" is '["github:Sustenaut/business-plan/.github/workflows/make-public.yml@refs/heads/main"]'
    And the result does not include "repository"
    And the result does not include "editors"
    And the result's "files" is '{"types": ["pdf", "cbor", "txt"], "max_bytes": 26214400, "kept": true}'
    When tenants.json's "sources" is asked whether it lists "github:Sustenaut/business-plan/.github/workflows/make-public.yml@refs/heads/main" as a reader or writer
    Then the result is "true"

  Scenario: The brand-public tenant is public, and only business-plan's brand-png workflow writes it: PNGs of the brand SVGs, kept, never cleaned
    When tenants.json's "brand-public" is read
    Then the result's "private" is "false"
    And the result's "write" is '["github:Sustenaut/business-plan/.github/workflows/brand-png.yml@refs/heads/main"]'
    And the result does not include "repository"
    And the result's "files" is '{"types": ["png"], "max_bytes": 26214400, "kept": true}'

  Scenario: The sources tenant is private: the review pod and business-plan's copy workflow read it, people with the storage-corpus role upload and move its heads, only raw papers are public, kept and never cleaned
    When tenants.json's "sources" is read
    Then the result's "private" is "true"
    And the result does not include "editors"
    And the result's "write" is '["team:storage-corpus"]'
    And the result's "public_types" is '["pdf"]'
    And the result's "read" is '["k8s:review/app", "github:Sustenaut/business-plan/.github/workflows/make-public.yml@refs/heads/main"]'
    And the result's "heads" is "true"
    And the result does not include "repository"
    And the result does not include "in_use"
    And the result's "files" is '{"types": ["pdf", "cbor", "json"], "max_bytes": 26214400, "kept": true}'

  Scenario: The publications tenant is private: people with the storage-corpus role write it, business-plan's publication workflow, pub-site's and estimate's deploys and the review pod read it, kept
    When tenants.json's "publications" is read
    Then the result's "private" is "true"
    And the result's "write" is '["team:storage-corpus"]'
    And the result's "read" is '["github:Sustenaut/business-plan/.github/workflows/publication.yml@refs/heads/main", "github:Sustenaut/pub-site/.github/workflows/deploy.yml@refs/heads/main", "github:Sustenaut/estimate/.github/workflows/deploy.yml@refs/heads/main", "k8s:review/app"]'
    And the result's "heads" is "true"
    And the result's "files.types" is '["gz"]'
    And the result's "files.kept" is "true"
    And the result does not include "in_use"
    And the result does not include "editors"
    And the result does not include "repository"

  Scenario: The wheels tenant is public, kept, never cleaned, and only storage's own mirror workflow writes it
    When tenants.json's "wheels" is read
    Then the result's "private" is "false"
    And the result does not include "repository"
    And the result's "write" is '["github:Sustenaut/storage/.github/workflows/mirror.yml@refs/heads/main"]'
    And the result's "files" is '{"types": ["whl"], "max_bytes": 26214400, "kept": true}'
    And the result does not include "in_use"

  Scenario: The terraform tenant is public, kept, never cleaned, serves the mirror protocol, and only storage's own mirror workflow writes it
    When tenants.json's "terraform" is read
    Then the result's "private" is "false"
    And the result does not include "repository"
    And the result's "providers" is "true"
    And the result's "write" is '["github:Sustenaut/storage/.github/workflows/mirror.yml@refs/heads/main"]'
    And the result's "files" is '{"types": ["zip"], "max_bytes": 104857600, "kept": true}'
    And the result does not include "in_use"

  Scenario: The pypi tenant is public, kept, never cleaned, serves a simple index, and only storage's own mirror workflow writes it
    When tenants.json's "pypi" is read
    Then the result's "private" is "false"
    And the result does not include "repository"
    And the result's "simple" is "true"
    And the result's "write" is '["github:Sustenaut/storage/.github/workflows/mirror.yml@refs/heads/main"]'
    And the result's "files" is '{"types": ["whl", "gz", "zip"], "max_bytes": 104857600, "kept": true}'
    And the result does not include "in_use"

  Scenario Outline: Each release tenant is read by its own owner's services alone: <tenant>
    When tenants.json's "<tenant>" is read
    Then the result's "private" is "true"
    And the result's "heads" is "true"
    And the result's "write" is '["<writer>"]'
    And the result's "read" is '[<readers>]'
    And the result's "files.types" is '["json"]'
    And the result's "files.kept" is "true"
    And the result does not include "repository"

    Examples:
      | tenant            | writer                                               | readers                 |
      | release-sustenaut | github:Sustenaut/release-controlplane/.github/workflows/hourly-board.yml@refs/heads/main | "k8s:release/app", "k8s:convergence/app" |
      | release-schryer   | github:schryer/release-controlplane/.github/workflows/hourly-board.yml@refs/heads/main   | "k8s:release-schryer/app" |

  Scenario Outline: One deployment's token can't read the other's tenant: <principal> on <tenant>
    When tenants.json's "<tenant>" is asked whether it lists "<principal>" as a reader or writer
    Then the result is "false"

    Examples:
      | tenant            | principal                                             |
      | release-sustenaut | k8s:release-schryer/app                               |
      | release-schryer   | k8s:release/app                                       |
      | release-schryer   | k8s:convergence/app                                   |
      | release-sustenaut | github:schryer/release-controlplane/.github/workflows/hourly-board.yml@refs/heads/main   |
      | release-schryer   | github:Sustenaut/release-controlplane/.github/workflows/hourly-board.yml@refs/heads/main |

  Scenario: The plane tenant is read and written by the convergence engine alone
    When tenants.json's "plane" is read
    Then the result's "private" is "true"
    And the result's "heads" is "true"
    And the result's "read" is '["k8s:convergence/app"]'
    And the result's "write" is '["k8s:convergence/app"]'
    And the result's "files" is '{"types": ["json"], "max_bytes": 1048576, "kept": true}'
    And the result does not include "repository"

  Scenario: The calls-storage tenant is the call log's buffer: only ingest reads, writes or deletes through the API
    When tenants.json's "calls-storage" is read
    Then the result is:
      """
      {"private": true, "inbox": true, "read": ["k8s:integrations/ingest"], "write": ["k8s:integrations/ingest"], "delete": ["k8s:integrations/ingest"]}
      """

  Scenario Outline: The convergence engine's buffers, only it and ingest write: <tenant>
    When tenants.json's "<tenant>" is read
    Then the result is:
      """
      {"private": true, "inbox": true, "read": ["k8s:integrations/ingest"],
       "write": ["k8s:convergence/app", "k8s:integrations/ingest"], "delete": ["k8s:integrations/ingest"]}
      """

    Examples:
      | tenant                   |
      | need-states              |
      | fleet-runs               |
      | calls-convergence-engine |

  Scenario: The calls-release-controlplane tenant is a call-log buffer both release deployments write
    When tenants.json's "calls-release-controlplane" is read
    Then the result is:
      """
      {"private": true, "inbox": true, "read": ["k8s:integrations/ingest"],
       "write": ["k8s:release/app", "k8s:release-schryer/app", "k8s:integrations/ingest"], "delete": ["k8s:integrations/ingest"]}
      """

  Scenario: Every buffer's deleter may also write and read it, to record its loads and move a file that won't load
    When the deleters of tenants.json's buffers are looked up
    Then the result's "problems" is "[]"
    And the result's "found" is "true"

  Scenario: The pinned k3s key set is the server's: an issuer and RSA signing keys
    When src/k8s.json is read
    Then the result's "issuer" is "https://kubernetes.default.svc.cluster.local"
    And the result's "kinds" is '["RSA"]'
    And the result's "hasKeys" is "true"

  Scenario: Every GitHub principal listed names one workflow, at main
    When the GitHub principals listed are looked up
    Then the result's "others" is "[]"
    And the result's "found" is "true"

  Scenario: The documents-drafts tenant: the docs workflow writes, reviewers read, the approver deletes, never kept, gone after 8 days
    When tenants.json's "documents-drafts" is read
    Then the result is:
      """
      {"private": true,
       "write": ["github:Sustenaut/docs/.github/workflows/candidate.yml@refs/heads/main"],
       "read": ["team:storage-docs-review"],
       "delete": ["team:storage-documents"],
       "expire_days": 8,
       "files": {"types": ["pdf", "txt", "json"], "kept": false}}
      """

  Scenario: The observability tenant: the evaluator says whether its rules ran, its page reads it, never kept, gone after 8 days
    When tenants.json's "observability" is read
    Then the result is:
      """
      {"private": true, "heads": true, "read": ["k8s:observability/page"], "write": ["k8s:observability/evaluator"],
       "expire_days": 8, "files": {"types": ["json"], "kept": false}}
      """

  Scenario: The signals buffer: observability's page reads what waits, and the ingest pod alone deletes
    When tenants.json's "signals" is read
    Then the result is:
      """
      {"private": true, "inbox": true, "read": ["k8s:integrations/ingest", "k8s:observability/page"],
       "write": ["k8s:observability/evaluator", "k8s:integrations/ingest"], "delete": ["k8s:integrations/ingest"]}
      """

  Scenario: The doc-link-checks buffer: pubrules' link check job, called from docs' ci.yml on main, writes the nightly link checks, the ingest pod alone loads and deletes them
    When tenants.json's "doc-link-checks" is read
    Then the result's "private" is "true"
    And the result's "inbox" is "true"
    And the result's "write" is '["github:Sustenaut/docs/.github/workflows/ci.yml@refs/heads/main job=Sustenaut/pubrules/.github/workflows/job-doc-links.yml", "k8s:integrations/ingest"]'
    And the result's "read" is '["k8s:integrations/ingest"]'
    And the result's "delete" is '["k8s:integrations/ingest"]'

  Scenario: The pubrules-checks buffer: the fleet nightly's pubrules facts job writes, the ingest pod alone loads and deletes
    When tenants.json's "pubrules-checks" is read
    Then the result's "write" is '["github:Sustenaut/release-controlplane/.github/workflows/fleet-nightly.yml@refs/heads/main job=Sustenaut/release-controlplane/.github/workflows/pubrules-facts.yml", "k8s:integrations/ingest"]'
    And the result's "read" is '["k8s:integrations/ingest"]'
    And the result's "delete" is '["k8s:integrations/ingest"]'
