// Tool-smoke fixture for #6012 — a use after move (E0382). rust-analyzer's own
// analysis does not report it; `cargo check` does, and rust-analyzer pushes that
// result and sends `workspace/diagnostic/refresh` right behind it.
fn main() {
    let s = String::from("a");
    let t = s;
    println!("{}{}", s, t);
}
