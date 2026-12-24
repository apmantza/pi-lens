namespace Tally;

/// <summary>Counts the words of a line.</summary>
class Counter
{
    static int Words(string line) => line.Split(' ').Length;

    static void Main()
    {
        int total = "three words here";
        System.Console.WriteLine(total + Words("two words"));
    }
}
