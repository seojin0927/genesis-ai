pub fn fetch_with_retry<F>(mut operation: F) -> Result<String, String>
where F: FnMut() -> Result<String, String> { operation() }
#[cfg(test)] mod tests { use super::*; #[test] fn retries() {
 let mut n=0; let value=fetch_with_retry(|| { n+=1; if n<3 {Err("x".into())} else {Ok("ok".into())} });
 assert_eq!(value.unwrap(), "ok"); assert_eq!(n,3);
 let mut failures=0; let error=crate::retry::retry(|| { failures+=1; Err::<(),_>(format!("failure-{failures}")) }, crate::retry::RetryPolicy { max_attempts: 2 }).unwrap_err();
 assert_eq!(failures,2); assert_eq!(error,"failure-2"); } }
