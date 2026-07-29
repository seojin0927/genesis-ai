pub fn prefix(value: &str, count: usize) -> &str { &value[..count.min(value.len())] }
#[cfg(test)] mod tests { use super::*; #[test] fn unicode(){assert_eq!(prefix("가나다",2),"가나");assert_eq!(prefix("ab",5),"ab");} }
