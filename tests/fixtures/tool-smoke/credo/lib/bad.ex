# Tool-smoke fixture: Credo reports the leftover IO.inspect.
defmodule Smoke do
  @moduledoc false
  def greet(name) do
    IO.inspect(name)
  end
end
