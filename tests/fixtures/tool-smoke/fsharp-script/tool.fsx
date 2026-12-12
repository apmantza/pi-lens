let rows: string[] = [| "1"; "2" |]

// LSP gate seed (#6050): fsautocomplete publishes an empty set before it checks
// a script, then FS0001 for this line.
let total = rows |> Array.sum
