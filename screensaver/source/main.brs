' Entry point of the Mango Display SCREENSAVER package.
'
' Roku starts a screensaver through RunScreenSaver(); a screensaver
' package must NOT define Main() or RunUserInterface() (and a channel
' must not define RunScreenSaver()), so this file replaces the channel's
' source/main.brs when screensaver/package.sh builds the package.
'
' Everything it shows is the channel's own scene: the same MainScene and
' components, running in screensaver mode (see m.screensaver in
' components/MainScene.brs). There is deliberately no logic here.
sub RunScreenSaver()
    screen = CreateObject("roSGScreen")
    port = CreateObject("roMessagePort")
    screen.setMessagePort(port)
    screen.CreateScene("MainScene")
    screen.show()

    ' the OS closes the screen on the first remote press
    while true
        msg = wait(0, port)
        if type(msg) = "roSGScreenEvent"
            if msg.isScreenClosed() then return
        end if
    end while
end sub
