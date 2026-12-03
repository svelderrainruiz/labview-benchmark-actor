using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// LBA-REQ-117 acceptance painter (frame-clock-probe.mjs). Paints the current Unix epoch milliseconds at the top left of
// the primary screen as a 44-bit barcode (row A) and its complement (row B), so a frame grabbed in the middle of a
// repaint fails the complement check instead of decoding to a wrong time. Once shown, it writes where it paints, in
// physical pixels, to the form.json path given as its argument.
//
//   csc.exe /nologo /target:winexe /r:System.Windows.Forms.dll /r:System.Drawing.dll /out:clock.exe clock.cs
//   clock.exe C:\fc\form.json
public class ClockForm : Form
{
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint period);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    public const int Bits = 44;
    public const int Cell = 24;
    readonly Timer timer = new Timer();

    public ClockForm(string formFile)
    {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(0, 0);
        ClientSize = new Size(Bits * Cell, 2 * Cell);
        TopMost = true;
        ShowInTaskbar = false;
        DoubleBuffered = true;
        BackColor = Color.White;
        timer.Interval = 1;
        timer.Tick += (s, e) => Invalidate();
        Shown += (s, e) =>
        {
            Rectangle r = RectangleToScreen(ClientRectangle);
            Rectangle screen = Screen.PrimaryScreen.Bounds;
            File.WriteAllText(formFile,
                "{\"x\":" + r.X + ",\"y\":" + r.Y + ",\"width\":" + r.Width + ",\"height\":" + r.Height +
                ",\"cell\":" + Cell + ",\"bits\":" + Bits + ",\"screenWidth\":" + screen.Width + ",\"screenHeight\":" + screen.Height + "}");
            timer.Start();
        };
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        long ms = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Graphics g = e.Graphics;
        for (int i = 0; i < Bits; i++)
        {
            bool bit = ((ms >> (Bits - 1 - i)) & 1L) == 1L;
            g.FillRectangle(bit ? Brushes.Black : Brushes.White, i * Cell, 0, Cell, Cell);
            g.FillRectangle(bit ? Brushes.White : Brushes.Black, i * Cell, Cell, Cell, Cell);
        }
    }

    [STAThread]
    public static void Main(string[] args)
    {
        SetProcessDPIAware();
        timeBeginPeriod(1);
        Application.Run(new ClockForm(args.Length > 0 ? args[0] : "form.json"));
    }
}
