pub fn parse_port(raw: &str) -> Result<u16,String> { let v=raw.trim().parse::<u16>().map_err(|_|"invalid".to_string())?; if v==0 {Err("invalid".into())} else {Ok(v)} }
pub fn parse_workers(raw: &str) -> Result<u16,String> { let v=raw.trim().parse::<u16>().map_err(|_|"invalid".to_string())?; if v==0 {Err("invalid".into())} else {Ok(v)} }
#[cfg(test)] mod tests { use super::*; #[test] fn parses(){assert_eq!(parse_port(" 80 ").unwrap(),80);assert!(parse_workers("0").is_err());assert_eq!(crate::parse::positive_u16(" 7 ").unwrap(),7);} }
