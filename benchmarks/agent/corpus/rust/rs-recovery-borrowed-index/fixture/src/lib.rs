use std::collections::HashMap;
pub fn build_index(values: Vec<String>) -> HashMap<&str, usize> {
 let mut output=HashMap::new();
 for (index, value) in values.into_iter().enumerate() { output.insert(value.as_str(), index); }
 output
}
#[cfg(test)] mod tests { use super::*; #[test] fn owns_keys(){let map=build_index(vec!["a".into(),"a".into()]);assert_eq!(map.get("a"),Some(&1));} }
