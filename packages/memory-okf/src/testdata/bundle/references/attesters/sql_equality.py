"""Attester: compares the executed SQL with the sanctioned computation bound to the claimed parameters."""


def attest(receipt, expected_sql):
    return {"ok": receipt["executed_sql"].strip() == expected_sql.strip()}
