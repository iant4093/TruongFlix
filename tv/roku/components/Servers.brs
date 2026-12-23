sub home()
    m.token = ""
    m.profiles = []
    if m.host = ""
        serverList("home")
        return
    end if
    m.status.text = "Enter a computer name or address. Use HTTPS outside your home network."
    labels = ["Change address    ·    " + m.host, "Enter access code"]
    if m.retry then labels.push("Retry connection")
    labels.push("Sign in with phone")
    labels.push("Switch server")
    heading = "Connect to your server"
    if m.serverName <> "" then heading = m.serverName
    rows(heading,labels,"home")
    if m.retry then m.list.jumpToItem = 2 else m.list.jumpToItem = 1
end sub

sub connectChoice(i as integer)
    if m.host = ""
        serverChoice(i)
    else if i = 0
        keyboard("Server name or address","host")
    else if i = 1
        keyboard("Access code","code")
    else if i = 2 and m.retry
        checkServer(m.retryToken)
    else if i = 2 or (i = 3 and m.retry)
        request("pair/start",{})
    else
        serverPicker()
    end if
end sub

sub connectAddress(text as string)
    url = addressFor(text)
    if url = ""
        m.status.text = "Enter a name, IP address or URL, such as computer.local or https://media.example.com."
        return
    end if
    m.host = url
    m.receive = true
    m.serverName = ""
    m.serverId = ""
    checkServer("")
end sub

sub checkServer(token as string)
    m.playersAvailable = invalid
    m.retry = false
    m.retryToken = ""
    m.profiles = []
    rows("Checking server…", [], "home")
    m.top.setFocus(true)
    m.list.visible = false
    m.token = token
    request("server/info")
    m.status.text = "Back to cancel    ·    " + m.host
end sub

sub serverChecked(r as object)
    if not r.ok and (r.status <= 0 or r.status >= 500)
        retryServer()
        return
    end if
    if m.serverId <> "" and (not r.ok or r.data.id <> m.serverId)
        ' Never replay credentials to a replacement server at the same URL.
        m.serverId = ""
        m.serverName = ""
        home()
        m.status.text = "Server identity changed. Check the address before signing in again."
        return
    end if
    if r.ok
        m.serverName = r.data.name.trim()
        m.serverId = r.data.id
    end if
    ' Older servers do not expose public metadata.
    if m.token <> "" then request("profiles") else home()
end sub

function serverLabel(entry as object) as string
    if entry.name <> "" then return entry.name + "    ·    " + entry.host
    return entry.host
end function

sub serverPicker()
    m.nearby = []
    serverList("servers")
    findServers()
end sub

sub serverList(stage as string)
    labels = []
    for each entry in m.saved
        labels.push(serverLabel(entry))
    end for
    labels.push("Enter server address")
    labels.push("Find nearby servers")
    m.visibleServers = []
    for each entry in m.nearby
        known = false
        for each saved in m.saved
            if saved.host = entry.host then known = true
        end for
        if not known
            labels.push("Nearby    ·    " + serverLabel(entry))
            m.visibleServers.push(entry)
        end if
    end for
    heading = "Switch server"
    if stage = "home" then heading = "Connect to your server"
    rows(heading,labels,stage)
    m.status.text = "Choose a server you recognize or enter its address."
end sub

sub findServers()
    if m.probe <> invalid then return
    m.status.text = "Looking for servers on your network…"
    m.probe = createObject("roSGNode","Request")
    m.probe.route = "nearby"
    m.probe.observeField("reply","serversFound")
    m.probe.control = "RUN"
end sub

sub serversFound()
    m.nearby = m.probe.reply.data
    m.probe = invalid
    if m.stage <> "servers" and (m.stage <> "home" or m.host <> "") then return
    if m.top.dialog <> invalid and m.top.dialog.isInFocusChain() then return
    cursor = m.list.itemFocused
    serverList(m.stage)
    if cursor >= 0 and cursor < m.list.content.getChildCount() then m.list.jumpToItem = cursor
    if m.visibleServers.count() = 0 then m.status.text = "No new servers found. Enter an address or check your network and try again."
end sub

sub serverActions()
    rows(serverLabel(m.selectedServer),["Connect","Forget server"],"savedServer")
    m.status.text = ""
end sub

sub serverChoice(i as integer)
    if m.stage = "servers" or m.stage = "home"
        if i < m.saved.count()
            m.selectedServer = m.saved[i]
            serverActions()
        else if i = m.saved.count()
            keyboard("Server name or address","newHost")
        else if i = m.saved.count()+1
            findServers()
        else
            entry = m.visibleServers[i-m.saved.count()-2]
            m.host = entry.host
            m.receive = true
            m.serverName = entry.name
            m.serverId = entry.id
            checkServer("")
        end if
    else if m.stage = "savedServer"
        if i = 0
            m.host = m.selectedServer.host
            m.token = ""
            m.retryToken = ""
            request("server")
        else
            rows("Forget this server?",["Cancel","Forget server"],"forgetServer")
            m.status.text = serverLabel(m.selectedServer)
        end if
    else if i = 0
        serverActions()
    else
        request("forget",{},m.selectedServer.host)
    end if
end sub

sub forgotten()
    m.cancelled = false
    for i = 0 to m.saved.count()-1
        if m.saved[i].host = m.selectedServer.host
            m.saved.delete(i)
            exit for
        end if
    end for
    if m.host = m.selectedServer.host
        m.host = ""
        m.token = ""
        m.profiles = []
        m.retryToken = ""
        m.serverName = ""
        m.serverId = ""
    end if
    serverList("servers")
end sub

sub retryServer()
    m.retry = true
    m.retryToken = m.token
    home()
    m.status.text = "Couldn’t reach the server. Check your connection or change the address."
end sub
