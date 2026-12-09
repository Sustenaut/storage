Feature: People's tokens: someone signed in to the team sign-in, with a storage role a tenant lists
  The storage service (src/storage.js) with an R2 bucket in memory, GitHub a
  fake service, and the team sign-in a fake service publishing a key made for
  the tests. {"a":1} is stored under
  015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862.

  Background:
    Given a scratch directory
    And the "team sign-in" service publishes its test keys
    And the tenant "corpus" is:
      """
      {"private": true, "heads": true, "write": ["team:storage-corpus"], "files": {"types": ["json"], "kept": true}}
      """
    And the tenant "shared" is:
      """
      {"private": false, "write": ["team:storage-documents"], "files": {"types": ["json"]}}
      """
    And the form "state" holding:
      | field | file       | content          |
      | file  | state.json | the text {"a":1} |

  Scenario: Someone with the role writes, recorded by their email
    Given requests carry a team sign-in token for "ann@example.org" with the roles '["storage-corpus"]'
    When I send "POST" to "/corpus/files" with the file "state"
    Then the answer is 200
    And the bucket's "corpus/f/015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862/state.json" has the metadata "by" set to "team:ann@example.org"

  Scenario: They may not upload in another person's name
    Given requests carry a team sign-in token for "ann@example.org" with the roles '["storage-corpus"]'
    And the form "state" holding:
      | field | file       | content          |
      | file  | state.json | the text {"a":1} |
      | for   |            | bob@example.org  |
    When I send "POST" to "/corpus/files" with the file "state"
    Then the answer is 200
    And the bucket's "corpus/f/015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862/state.json" has no metadata "for"

  Scenario: They read what they may write, and move its head, which the log keeps by their email
    Given the bucket already holds:
      | key                                                                                  | content          |
      | corpus/f/015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862/state.json | the text {"a":1} |
    And requests carry a team sign-in token for "ann@example.org" with the roles '["storage-corpus"]'
    And requests carry the header "If-None-Match" set to "*"
    When I send "PUT" to "/corpus/head/latest" with:
      """
      {"hash": "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862"}
      """
    Then the answer is 200
    And the answer includes '"principal":"team:ann@example.org"'
    When I GET "/corpus/head/latest"
    Then the answer is 200
    And the answer includes '{"a":1}'

  Scenario Outline: Without the role a tenant lists, nothing is written or read: <roles>
    Given requests carry a team sign-in token for "ann@example.org" with the roles '<roles>'
    When I send "POST" to "/corpus/files" with the file "state"
    Then the answer is 403
    And the answer includes "team:ann@example.org may not write here"
    And the bucket holds 0 objects
    When I GET "/corpus/f/015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862/state.json"
    Then the answer is 403

    Examples:
      | roles                           |
      | []                              |
      | ["storage-documents"]           |
      | ["controller"]                  |
      | ["storage-corpus@example.org"]  |

  Scenario: A public tenant takes it too
    Given requests carry a team sign-in token for "ann@example.org" with the roles '["storage-documents"]'
    When I send "POST" to "/shared/files" with the file "state"
    Then the answer is 200

  Scenario: The sign-in's keys unread, nobody signed in is let in
    Given the "team sign-in" service can't be reached
    And requests carry a team sign-in token for "ann@example.org" with the roles '["storage-corpus"]'
    When I send "POST" to "/corpus/files" with the file "state"
    Then the answer is 401
    And the bucket holds 0 objects

  Scenario: A person deletes nothing from a buffer unless its delete list says so
    Given the tenant "buffer" is:
      """
      {"private": true, "inbox": true, "write": ["team:storage-corpus"], "delete": []}
      """
    And requests carry a team sign-in token for "ann@example.org" with the roles '["storage-corpus"]'
    When I send "DELETE" to "/buffer/batches/job-1.json"
    Then the answer is 403
