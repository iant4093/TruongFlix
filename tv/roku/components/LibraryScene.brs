sub init()
    m.top.backgroundURI = ""
    m.top.backgroundColor = "0x141414ff"
    m.heading = m.top.findNode("heading")
    m.list = m.top.findNode("choices")
    m.status = m.top.findNode("status")
    m.player = m.top.findNode("player")
    m.timer = m.top.findNode("timer")
    m.list.observeField("itemSelected", "choose")
    m.player.observeField("state", "playerState")
    m.timer.observeField("fire", "heartbeat")
    m.host = "http://"
    home()
end sub

sub home()
    m.token = ""
    m.key = ""
    m.query = ""
    m.status.text = "Use HTTPS or a trusted home network."
    rows("Connect to your server", ["Server address", "Enter access code"], "home")
end sub

sub rows(title as string, labels as object, stage as string)
    m.heading.text = title
    m.stage = stage
    list = CreateObject("roSGNode","ContentNode")
    for each label in labels
        node = list.createChild("ContentNode")
        node.title = label
    end for
    m.list.content = list
    m.list.setFocus(true)
    if labels.count() = 0 then m.status.text = "No titles found."
end sub

sub keyboard(title as string, stepName as string)
    dialog = CreateObject("roSGNode","KeyboardDialog")
    m.input = stepName
    dialog.title = title
    dialog.buttons = ["Continue","Cancel"]
    if stepName = "host" then dialog.text = m.host
    dialog.keyboard.textEditBox.secureMode = stepName <> "host"
    dialog.observeField("buttonSelected","entered")
    m.top.dialog = dialog
end sub

sub entered()
    dialog = m.top.dialog
    value = dialog.text
    dialog.close = true
    if dialog.buttonSelected <> 0 then return
    if m.input = "host"
        if left(value,7) <> "http://" and left(value,8) <> "https://"
            m.status.text = "Enter a full URL including the port."
            return
        end if
        if right(value,1) = "/" then value = left(value,len(value)-1)
        m.host = value
        m.status.text = m.host
        m.list.jumpToItem = 1
    else if m.input = "code"
        request("login",{code:value})
    else
        request("unlock",{profile:m.profile,pin:value})
    end if
end sub

sub request(route as string, body = invalid as dynamic, query = "" as string)
    task = CreateObject("roSGNode","Request")
    task.route = route
    task.token = m.token
    task.url = m.host + "/api/" + route + query
    if body <> invalid then task.body = FormatJson(body)
    if route = "stop"
        m.stopping = task
    else if route = "progress"
        m.progress = task
        task.observeField("reply","checkProgress")
    else
        m.status.text = "Loading…"
        m.task = task
        task.observeField("reply","received")
    end if
    task.control = "RUN"
end sub

sub choose()
    i = m.list.itemSelected
    if m.stage = "home"
        if i = 0
            keyboard("Server address including port","host")
        else
            keyboard("Access code","code")
        end if
    else if m.stage = "profiles"
        p = m.profiles[i]
        m.key = ""
        m.profile = p.id
        if p.locked
            keyboard("Profile PIN","pin")
        else
            loadLibrary()
        end if
    else if m.stage = "library"
        m.index = i
        request("title",invalid,m.query+"&item="+m.titles[i].key)
    else if m.stage = "title"
        if i = 0
            m.active = m.detail.play
        else
            episode = m.detail.episodes[i-1]
            m.active = {type:"episode",id:episode.id,label:episode.title}
        end if
        request("play",{profile:m.profile,key:m.key,type:m.active.type,id:m.active.id,formats:["mp4:h264:aac"]})
    end if
end sub

sub loadLibrary()
    m.query = "?profile="+m.profile.toStr()+"&key="+m.key
    request("library",invalid,m.query)
end sub

sub received()
    r = m.task.reply
    if not r.ok
        m.status.text = "Request failed. Check the server address, access code or profile PIN."
        return
    end if
    m.status.text = ""
    data = r.data
    if r.route = "login"
        m.token = data.token
        request("profiles")
    else if r.route = "profiles"
        m.profiles = data
        viewers()
    else if r.route = "unlock"
        m.key = data.key
        loadLibrary()
    else if r.route = "library"
        m.titles = data.all
        library()
    else if r.route = "title"
        m.detail = data
        if data.play = invalid
            m.status.text = "No playable file."
            return
        end if
        labels = ["Play    "+data.play.label]
        for each episode in data.episodes
            labels.push("S"+episode.season.toStr()+" E"+episode.episode.toStr()+"    "+episode.title)
        end for
        rows(data.item.title,labels,"title")
    else if r.route = "play"
        m.stream = data
        content = CreateObject("roSGNode","ContentNode")
        content.title = data.title
        content.url = m.host + data.url
        content.streamFormat = "mp4"
        if data.mode = "hls" then content.streamFormat = "hls"
        content.playStart = data.start - data.offset
        m.player.content = content
        m.player.visible = true
        m.player.setFocus(true)
        m.player.control = "play"
        m.timer.control = "start"
    end if
end sub

sub viewers()
    labels = []
    for each p in m.profiles
        labels.push(p.name)
    end for
    rows("Who’s watching?",labels,"profiles")
end sub

sub library()
    labels = []
    for each title in m.titles
        labels.push(title.title)
    end for
    rows("Library",labels,"library")
end sub

sub heartbeat()
    if not m.player.visible then return
    seconds = 0
    if m.player.state = "playing" then seconds = 8
    request("progress",{profile:m.profile,key:m.key,type:m.active.type,id:m.active.id,token:m.stream.token,time:m.player.position+m.stream.offset,duration:m.player.duration+m.stream.offset,watched:seconds})
end sub

sub checkProgress()
    r = m.progress.reply
    if not r.ok
        stopVideo()
    else if r.data.blocked <> invalid
        stopVideo()
    end if
end sub

sub stopVideo()
    if not m.player.visible then return
    m.timer.control = "stop"
    heartbeat()
    m.player.visible = false
    m.player.control = "stop"
    request("stop",{token:m.stream.token})
    m.list.setFocus(true)
end sub

sub playerState()
    if m.player.state = "error" or m.player.state = "finished" then stopVideo()
end sub

function onKeyEvent(key as string,press as boolean) as boolean
    if key <> "back" or not press then return false
    if m.player.visible
        stopVideo()
    else if m.stage = "title"
        library()
        m.list.jumpToItem = m.index
    else if m.stage = "library"
        viewers()
    else if m.stage = "profiles"
        home()
    else
        return false
    end if
    return true
end function
