def user_key(raw: str) -> str:
    value = raw.strip().lower()
    if not value: raise ValueError('empty identifier')
    return 'user:' + value
